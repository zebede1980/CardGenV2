// Character generation methods — extends APIHandler via prototype

// Naming support for the paths where the *model* still picks the name: "Any
// culture" mode, non-human name styles, and eras the name bank's sources don't
// reach. Everywhere else the name comes from NameBank (src/scripts/name-bank.js),
// which draws real names from published name data — see the comment there for
// why. History and the overused-name ban list live in NameBank so both kinds of
// path share one copy and can't drift apart.
// Token cap for calls that write a whole card: the main card call (plain and
// web-search) and AI Revise, which returns the full card as JSON. GLM 5.3 always
// reasons and the reasoning counts against this: on 2026-10-15 one card used
// ~24,500 characters of reasoning plus a ~10,000-character card, close to the
// old 8192. On 2026-12-14 DeepSeek V4 Pro used up 16384 the same way. It is
// only a ceiling, so the headroom costs nothing unless used; the proxy lowers it
// for a model that can't write that much.
const MAIN_CARD_MAX_TOKENS = 32768;

// ── Card tags ────────────────────────────────────────────────────────────────
// The tags generateTags picks from, by group, with how many of each a card
// gets. Home's browser filters by these, so a word that means the same as one
// here should map onto it (CARD_TAG_SYNONYMS) rather than become a new tag.
const CARD_TAG_VOCABULARY = {
  who: { pick: "exactly 1", tags: ["female", "male", "non-binary", "group", "narrator"],
    note: '"group" when the card plays several main characters; "narrator" for a scenario or world card with no single main character' },
  setting: { pick: "1-2", tags: ["modern", "fantasy", "sci-fi", "historical", "medieval", "post-apocalyptic", "cyberpunk", "supernatural", "steampunk", "western", "space", "dystopia", "mythology", "school", "college", "workplace", "military", "small town", "rural", "royal court"] },
  species: { pick: "1-2", tags: ["human", "elf", "dwarf", "orc", "demon", "succubus", "angel", "vampire", "werewolf", "kemonomimi", "monster girl", "dragon", "fairy", "mermaid", "ghost", "undead", "android", "robot", "alien", "slime", "giantess", "shapeshifter"],
    note: '"human" when the character is human; "kemonomimi" for animal ears/tails on a human' },
  role: { pick: "1-2", tags: ["student", "teacher", "boss", "coworker", "neighbour", "roommate", "wife", "husband", "girlfriend", "boyfriend", "ex", "childhood friend", "best friend", "rival", "stranger", "milf", "maid", "nurse", "doctor", "scientist", "police", "detective", "soldier", "knight", "mage", "witch", "warrior", "adventurer", "hunter", "mercenary", "assassin", "thief", "pirate", "criminal", "villain", "hero", "royalty", "noble", "celebrity", "athlete", "artist", "musician", "bartender", "waitress", "shopkeeper", "gamer", "goth", "cheerleader", "captive", "captor"],
    note: "what the character is to the user, or does for a living" },
  personality: { pick: "2-3", tags: ["dominant", "submissive", "shy", "confident", "flirty", "seductive", "sweet", "cold", "sarcastic", "playful", "cheerful", "grumpy", "stoic", "innocent", "mysterious", "motherly", "protective", "possessive", "jealous", "yandere", "tsundere", "kuudere", "dandere", "bratty", "tomboy", "nerdy", "lazy", "arrogant", "kind", "cruel", "manipulative", "clumsy", "energetic", "lonely"] },
  tone: { pick: "1-2", tags: ["romance", "slow burn", "comedy", "drama", "dark", "wholesome", "slice of life", "adventure", "action", "mystery", "horror", "angst", "thriller"] },
  content: { pick: "exactly 1", tags: ["nsfw", "sfw"],
    note: '"nsfw" when the card is built around sex or clearly expects explicit scenes; otherwise "sfw"' },
};
const CARD_TAG_SYNONYMS = {
  "scifi": "sci-fi", "sci fi": "sci-fi", "science fiction": "sci-fi", "science-fiction": "sci-fi",
  "post apocalyptic": "post-apocalyptic", "postapocalyptic": "post-apocalyptic", "apocalypse": "post-apocalyptic",
  "non binary": "non-binary", "nonbinary": "non-binary", "enby": "non-binary",
  "multiple characters": "group", "multiple": "group", "ensemble": "group",
  "scenario": "narrator", "world": "narrator", "rpg": "narrator",
  "neighbor": "neighbour", "slow-burn": "slow burn", "slice-of-life": "slice of life",
  "catgirl": "kemonomimi", "cat girl": "kemonomimi", "foxgirl": "kemonomimi", "fox girl": "kemonomimi", "nekomimi": "kemonomimi",
  "monstergirl": "monster girl", "monster-girl": "monster girl", "robot girl": "android",
  "mommy": "milf", "mother figure": "motherly", "brat": "bratty", "dom": "dominant", "sub": "submissive",
  "office": "workplace", "high school": "school", "university": "college",
  "royal": "royalty", "princess": "royalty", "prince": "royalty", "queen": "royalty", "king": "royalty",
  "wizard": "mage", "sorceress": "mage", "sorcerer": "mage", "cop": "police", "nsfw-friendly": "nsfw", "smut": "nsfw",
};
const CARD_TAG_MAX_EXTRA = 2;

function cardTagVocabularySet() {
  return new Set(Object.values(CARD_TAG_VOCABULARY).flatMap((g) => g.tags));
}

/** Lowercase, synonyms folded, deduplicated; vocabulary tags first, then at most two others. */
function normalizeCardTags(raw) {
  const known = cardTagVocabularySet();
  const seen = new Set();
  const inList = [];
  const extra = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    let tag = String(item == null ? "" : item).toLowerCase().replace(/[_#"'`]/g, " ").replace(/\s+/g, " ").trim();
    tag = CARD_TAG_SYNONYMS[tag] || tag;
    if (!tag || tag.length > 25 || seen.has(tag) || !/^[a-z0-9][a-z0-9 -]*$/.test(tag)) continue;
    seen.add(tag);
    if (known.has(tag)) inList.push(tag);
    else if (tag.split(" ").length <= 3) extra.push(tag);
  }
  return [...inList.slice(0, 14), ...extra.slice(0, CARD_TAG_MAX_EXTRA)];
}

/** The tag array in a model reply (reasoning, code fences and chatter around it ignored). */
function parseCardTagReply(output) {
  const text = String(output || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/```(?:json)?/gi, "");
  const candidates = text.match(/\[[\s\S]*?\]/g) || [];
  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(candidates[i]);
      if (Array.isArray(parsed)) {
        const tags = normalizeCardTags(parsed);
        if (tags.length) return tags;
      }
    } catch (_) { /* try the next one */ }
  }
  return [];
}

function buildCardTagPrompt(character) {
  const c = character || {};
  const groups = Object.entries(CARD_TAG_VOCABULARY).map(([name, g]) =>
    `- ${name} (${g.pick}${g.note ? `; ${g.note}` : ""}): ${g.tags.join(", ")}`).join("\n");
  const systemPrompt = `You tag roleplay character cards so they can be found again in a large collection. Read the card and choose tags from this list:

${groups}

Rules:
- Take the stated number from each group. Choose what the card is mainly about, not every passing detail.
- For a group card, tag the main characters together (their genders: "group"; their species: the one or two that matter).
- Use the tags exactly as written above.
- You may add at most ${CARD_TAG_MAX_EXTRA} tags that are not in the list, and only for something that defines this card and nothing above covers (a lowercase word or two).
- Output ONLY a JSON array of strings, nothing else.`;
  const userPrompt = `Name: ${c.name || "Unknown"}
Description: ${String(c.description || "").slice(0, 1500)}
Personality: ${String(c.personality || "").slice(0, 500)}
Scenario: ${String(c.scenario || "").slice(0, 500)}
First message: ${String(c.firstMessage || c.first_mes || "").slice(0, 400)}

Output the JSON array of tags only.`;
  return { systemPrompt, userPrompt };
}

const NameGenShared = (() => {
  // Every Western naming tradition now comes from NameBank (see
  // src/scripts/name-bank.js), which draws real names from published name
  // data. This list is only used in "Any culture" mode, where the model is
  // asked to name the character itself and a tradition is assigned to it to
  // stop it defaulting to the same Anglo-American picks every time.
  const WORLD_TRADITIONS = [
    "English or British (including classic English surnames and given names)",
    "Irish (Gaelic and anglicised Irish names)",
    "Scottish (Highland and Lowland traditions)",
    "North American (classic American or Canadian names)",
    "Australian or New Zealand",
    "Eastern European — Polish, Czech, Slovak, or Romanian",
    "Slavic — Russian, Ukrainian, Bulgarian, or Serbian",
    "Scandinavian — Norwegian, Swedish, Danish, or Icelandic",
    "Celtic — Welsh, Scottish Gaelic, Irish Gaelic, or Breton",
    "Iberian — Spanish, Portuguese, Catalan, or Basque",
    "Italian or Sicilian",
    "Greek — modern or classical",
    "Turkish, Azerbaijani, or Uzbek",
    "Arabic — Levantine, Gulf, or North African",
    "Persian or Dari",
    "South Asian — Hindi, Bengali, Tamil, Punjabi, or Urdu",
    "Japanese",
    "Korean",
    "Chinese — Mandarin or Cantonese romanisation",
    "Vietnamese or Thai",
    "Filipino or Tagalog",
    "West African — Yoruba, Igbo, Akan, or Hausa",
    "East African — Swahili, Amharic, or Somali",
    "Southern African — Zulu, Xhosa, or Shona",
    "Hebrew or Yiddish",
    "Armenian or Georgian",
    "Finnish, Estonian, or Sami",
    "Baltic — Lithuanian or Latvian",
    "Hungarian or Magyar",
    "Dutch or Flemish",
    "German or Austrian",
    "French or Occitan",
    "Albanian or Macedonian",
    "Mongolian, Kazakh, or Kyrgyz",
    "Indigenous Mesoamerican — Nahuatl or Maya inspired",
  ];

  // Stops the model inventing plausible-sounding-but-fake names when asked
  // for a tradition it has thin training data on (Sami, Breton, Basque,
  // Baltic, Mesoamerican, etc.) instead of guessing wrong.
  const AUTHENTICITY_GUARD = `**AUTHENTICITY OVER INVENTION:** Only use a name if you are confident it is a real, attested name from the assigned tradition — not a plausible-sounding invention. If you are not sure a name is genuinely authentic, pick a different real name from a closely related, better-known culture in the same region instead of guessing.`;

  // Counters LLM mode-collapse, where the same 2-3 "safe" names get produced
  // for a given culture every time (e.g. always "Yuki Tanaka" for Japanese).
  const AVOID_DEFAULT_GUARD = `**AVOID YOUR DEFAULT PICK:** Don't reach for the single most common or stereotypical name you'd normally produce for this tradition. Choose something you'd consider a distinctive, less-obvious choice while staying authentic.`;

  const STYLE_HISTORY_KEY = "cardgenv2_recent_styles";
  const STYLE_HISTORY_MAX = 6;

  function readList(key) {
    try {
      const arr = JSON.parse(localStorage.getItem(key) || "[]");
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function recordStyle(style) {
    try {
      localStorage.setItem(STYLE_HISTORY_KEY,
        JSON.stringify([...readList(STYLE_HISTORY_KEY), style].slice(-STYLE_HISTORY_MAX)));
    } catch {
      // localStorage unavailable/full — history just won't persist this run
    }
  }

  // Picks a style while avoiding whichever styles were picked most recently,
  // so the same cultural tradition can't repeat back-to-back across calls.
  function pickStyle(pool) {
    const recent = readList(STYLE_HISTORY_KEY);
    const available = pool.filter((s) => !recent.includes(s));
    const choices = available.length ? available : pool;
    const choice = choices[Math.floor(Math.random() * choices.length)];
    recordStyle(choice);
    return choice;
  }

  // The Western subsets, for the model-driven paths that still have to honour
  // the cultural default — a medieval or far-future character, or a demon, gets
  // no help from the name bank but should still be Western when that's the
  // setting.
  const ANGLO_TRADITIONS = WORLD_TRADITIONS.slice(0, 5);
  const WESTERN_TRADITIONS = [
    ...ANGLO_TRADITIONS,
    ...WORLD_TRADITIONS.filter((t) => /^(Scandinavian|Celtic|Iberian|Italian|Greek|Dutch|German|French)/.test(t)),
  ];

  function traditionsFor(mode) {
    if (mode === "anglo") return [...ANGLO_TRADITIONS];
    if (mode === "western") return [...WESTERN_TRADITIONS];
    return [...WORLD_TRADITIONS];
  }

  return {
    WORLD_TRADITIONS,
    ANGLO_TRADITIONS,
    WESTERN_TRADITIONS,
    traditionsFor,
    AUTHENTICITY_GUARD,
    AVOID_DEFAULT_GUARD,
    // The recently-generated-name history and the overused-name ban list both
    // live in NameBank so the local and model-driven paths share one copy.
    get BANNED_NAMES_BLOCK() { return NameBank.BANNED_NAMES_BLOCK; },
    recentNames: (...args) => NameBank.recentNames(...args),
    recordNames: (...args) => NameBank.recordNames(...args),
    pickStyle,
  };
})();

// Where the character's culture comes from, and how it reaches the prompts.
//
// The app defaults to Western characters because that is what its owner
// generates; a concept that names a country, culture, era, language or real
// person overrides it completely, which is what makes the default safe to apply
// everywhere. "Any culture" turns the steer off and restores the old behaviour
// of assigning a random world tradition on every generation.
const CultureSteer = (() => {
  const REGIONS = {
    western: "Britain and Ireland, continental Western and Northern Europe, North America, or Australia and New Zealand",
    anglo: "Britain and Ireland, North America, or Australia and New Zealand",
  };

  function mode() {
    const value = window.config?.get("app.characterCulture");
    return value === "anglo" || value === "global" ? value : "western";
  }

  function usesBank() {
    return mode() !== "global";
  }

  /** The setting/nationality steer. Empty string in "Any culture" mode. */
  function block() {
    const current = mode();
    if (current === "global") return "";
    return `**CULTURAL SETTING — DEFAULT:** Unless the player's concept says otherwise, set this character in the Western world — ${REGIONS[current]} — and give them a nationality, cultural background and frame of reference to match. This is a default, not a restriction: if the concept names a country, city, culture, language, historical period or real person, follow the concept exactly and ignore this default. Never add an exotic cultural background the concept didn't ask for just for variety's sake.`;
  }

  /** Same steer, phrased for the idea-brainstorming prompts. */
  function ideasBlock() {
    const current = mode();
    if (current === "global") return "";
    return `- Setting default: unless the user's input points elsewhere, set the ideas in the Western world — ${REGIONS[current]}. If the user names a place, culture or era, follow them instead. Vary genre, tone and premise freely — the default is about where characters are from, not about telling the same story four times.`;
  }

  return { mode, usesBank, block, ideasBlock, REGIONS };
})();

Object.assign(APIHandler.prototype, {

  async generateCharacter(
    prompt,
    characterName,
    onStream = null,
    pov = "third",
    lorebook = null,
    cardType = "single",
  ) {
    const characterPrompt = this.buildCharacterPrompt(
      prompt,
      characterName,
      pov,
      lorebook,
      cardType,
    );
    const model = this.config.get("api.text.model") || "glm-4-6";

    this.config.log("Using text model:", model);
    this.config.log("Character name provided:", characterName || "(AI will generate)");

    const data = {
      model: model,
      messages: [
        { role: "system", content: characterPrompt.systemPrompt },
        { role: "user", content: characterPrompt.userPrompt },
      ],
      temperature: 0.8,
      max_tokens: MAIN_CARD_MAX_TOKENS,
      stream: !!onStream,
      __jobLabel: "Character card",
    };

    if (onStream) {
      // Opt into server-side buffering so a phone locking mid-generation does
      // not lose the character (and does not silently regenerate a new one).
      data.resumable = true;
      const response = await this.makeRequest("/chat/completions", data, false, true);
      const output = await this.handleStreamResponse(response, onStream, { warnOnTruncation: false });
      return this._checkCardWritten(output, this.lastStreamStats);
    } else {
      let response;
      try {
        // Full character generations are expensive; hold the result server-side
        // so a dropped connection collects it rather than paying twice.
        data.resumable = true;
        response = await this.makeRequest("/chat/completions", data, false, false);
      } catch (error) {
        if (error.message.includes("401") || error.message.includes("Authorization")) {
          this.config.log("Trying alternative auth methods...");
          response = await this.tryAlternativeAuth("/chat/completions", data);
        } else {
          throw error;
        }
      }
      const message = response?.choices?.[0]?.message || {};
      const stats = {
        finishReason: response?.choices?.[0]?.finish_reason || null,
        reasoningChars: (message.reasoning || message.reasoning_content || "").length,
      };
      // Not processNormalResponse: it would fall back to returning the
      // reasoning as if it were the card.
      return this._checkCardWritten(message.content || "", stats);
    }
  },

  /**
   * The main card call is the one everything else builds on. An empty reply
   * used to flow on into the finishing calls, which then dressed up a blank
   * card; and GLM 5.3 reasoning until it ran out of tokens surfaced only as a
   * vague "hit the token limit". Stop here and say what actually happened.
   */
  _checkCardWritten(output, { finishReason = null, reasoningChars = 0 } = {}) {
    const text = (output || "").trim();
    const model = this.config.get("api.text.model") || "The model";

    this.lastFinishReason = finishReason || null;
    // The first message comes last, so a cut-off card has half of one or none.
    if (text && finishReason === "length") throw this._cutOffError("The character card", { reasoningChars });
    if (text.length >= 50 && (/^#/m.test(text) || text.length > 600)) return output;

    if (!text && finishReason === "length" && reasoningChars > 0) {
      throw new Error(
        `${model} used its whole token budget thinking and wrote no card. ` +
        `This usually means it was hesitating over the content rather than running out of room. ` +
        `Try again, or switch to a different model.`,
      );
    }
    if (!text) {
      throw new Error(
        `${model} returned an empty reply${finishReason ? ` (finish: ${finishReason})` : ""}. ` +
        `Try again, or switch to a different model.`,
      );
    }
    // Short and with no card headings: almost always a refusal. Show it.
    throw new Error(`${model} didn't write a card. It said: "${text.slice(0, 300)}"`);
  },

  /** For a whole-card reply that stopped at the token limit: never use half of one. */
  _cutOffError(what, { reasoningChars = 0 } = {}) {
    const model = this.config.get("api.text.model") || "The model";
    const why = reasoningChars > 0
      ? `${model} spent ${reasoningChars.toLocaleString("en-GB")} characters thinking before and while writing it. `
      : "";
    return new Error(`${what} hit the token limit and was cut off, so it wasn't used. ${why}Try again, or switch to a different model.`);
  },

  // Silent (non-streaming) character generation for batch use
  async generateCharacterSilent(prompt, characterName, pov = "third", lorebook = null, cardType = "single") {
    return this.generateCharacter(prompt, characterName, null, pov, lorebook, cardType);
  },

  /**
   * Generate a character with web-search-augmented prompt.
   * Uses buildSearchAugmentedPrompt to weave verified details into the LLM prompt.
   */
  async generateCharacterWithSearch(
    prompt, characterName, searchResults, onStream = null, pov = "third", lorebook = null, cardType = "single",
  ) {
    const characterPrompt = this.buildSearchAugmentedPrompt(
      prompt, characterName, searchResults, pov, lorebook, cardType,
    );
    const model = this.config.get("api.text.model") || "glm-4-6";

    this.config.log("Using text model:", model);
    this.config.log("Character name provided:", characterName || "(AI will generate)");
    this.config.log("Search-augmented prompt: using", (characterPrompt.systemPrompt || "").length, "system chars");

    const data = {
      model: model,
      messages: [
        { role: "system", content: characterPrompt.systemPrompt },
        { role: "user", content: characterPrompt.userPrompt },
      ],
      temperature: 0.8,
      max_tokens: MAIN_CARD_MAX_TOKENS,
      stream: !!onStream,
      __jobLabel: "Character card",
    };

    if (onStream) {
      // Opt into server-side buffering so a phone locking mid-generation does
      // not lose the character (and does not silently regenerate a new one).
      data.resumable = true;
      const response = await this.makeRequest("/chat/completions", data, false, true);
      const output = await this.handleStreamResponse(response, onStream, { warnOnTruncation: false });
      return this._checkCardWritten(output, this.lastStreamStats);
    } else {
      let response;
      try {
        // Full character generations are expensive; hold the result server-side
        // so a dropped connection collects it rather than paying twice.
        data.resumable = true;
        response = await this.makeRequest("/chat/completions", data, false, false);
      } catch (error) {
        if (error.message.includes("401") || error.message.includes("Authorization")) {
          this.config.log("Trying alternative auth methods...");
          response = await this.tryAlternativeAuth("/chat/completions", data);
        } else {
          throw error;
        }
      }
      const message = response?.choices?.[0]?.message || {};
      const stats = {
        finishReason: response?.choices?.[0]?.finish_reason || null,
        reasoningChars: (message.reasoning || message.reasoning_content || "").length,
      };
      // Not processNormalResponse: it would fall back to returning the
      // reasoning as if it were the card.
      return this._checkCardWritten(message.content || "", stats);
    }
  },

  /**
   * Build a search-augmented character prompt by injecting verified web
   * details directly into the system prompt before the template section.
   */
  buildSearchAugmentedPrompt(concept, characterName, searchResults, pov = "third", lorebook = null, cardType = "single") {
    // Delegate non-single card types to existing builders unchanged
    if (cardType === "group") return this._buildGroupPrompt(concept, characterName, lorebook);
    if (cardType === "scenario") return this._buildScenarioPrompt(concept, characterName, lorebook);
    if (cardType === "persona") return this._buildPersonaPrompt(concept, characterName, lorebook);

    // Start with the existing base prompts
    const basePrompt = this.buildCharacterPrompt(concept, characterName, pov, lorebook, cardType);

    // Build the verified-details injection block
    const sections = [];
    sections.push("---");
    sections.push("");
    sections.push("**🔍 VERIFIED CHARACTER DETAILS (from web search):**");
    sections.push("");
    sections.push("The following details about this character/person were found via web search. **You MUST use these verified details as the ground truth for your generation.** Do not contradict or invent alternative facts where these details exist.");

    if (searchResults.biographical) {
      sections.push("");
      sections.push("**Biographical / Background:**");
      sections.push(searchResults.biographical);
    }
    if (searchResults.appearance) {
      sections.push("");
      sections.push("**Physical Appearance:**");
      sections.push(searchResults.appearance);
    }
    if (searchResults.personality) {
      sections.push("");
      sections.push("**Personality / Character Traits:**");
      sections.push(searchResults.personality);
    }
    if (searchResults.keyFacts) {
      sections.push("");
      sections.push("**Key Facts / Notable Details:**");
      sections.push(searchResults.keyFacts);
    }

    sections.push("");
    sections.push("**IMPORTANT:** Use these verified details for accuracy. If the character is a fictional character from a specific work, set the scenario in that universe. If it's a real person, ground the character in reality.");
    sections.push("---");

    const injectedBlock = sections.join("\n");

    // Insert the search context right before the template header
    const insertionMarker = "### **Character Profile Template**";
    const insertionPoint = basePrompt.systemPrompt.indexOf(insertionMarker);
    if (insertionPoint !== -1) {
      basePrompt.systemPrompt =
        basePrompt.systemPrompt.slice(0, insertionPoint) +
        injectedBlock + "\n\n" +
        basePrompt.systemPrompt.slice(insertionPoint);
    } else {
      basePrompt.systemPrompt += "\n\n" + injectedBlock;
    }

    return basePrompt;
  },

  /**
   * The name instruction for a full character card.
   *
   * In Western/Anglo mode the app draws a shortlist of real names from NameBank
   * and asks the model to pick one, because the model cannot be relied on to
   * pick a *different* name each time — left to itself it returns the same
   * handful however the prompt is worded. The model still chooses which name,
   * since only it knows the character's gender from the concept.
   *
   * In "Any culture" mode there is no bank to draw from, so it falls back to
   * assigning a world naming tradition and letting the model name the
   * character, with the anti-repetition guards that path needs.
   */
  _buildNameInstruction() {
    const recent = NameGenShared.recentNames();
    const recentBan = recent.length
      ? `\n- Also avoid reusing any of these recently-generated names: ${recent.slice(-15).join(", ")}`
      : "";

    if (!CultureSteer.usesBank()) {
      const nameStyle = NameGenShared.pickStyle(NameGenShared.WORLD_TRADITIONS);
      return `**NAME — CULTURAL DIVERSITY REQUIRED:** For this character's name, draw from a **${nameStyle}** naming tradition. Use authentic first names and surnames (or single names where culturally appropriate) from that tradition. Exception: if the player's concept explicitly places the character in a clearly different culture or time period, use whatever is most historically and geographically accurate for that context.

${NameGenShared.AUTHENTICITY_GUARD}

${NameGenShared.AVOID_DEFAULT_GUARD}

**BANNED — do NOT use any of the following overused AI-generated names:**
${NameGenShared.BANNED_NAMES_BLOCK}${recentBan}`;
    }

    const shortlist = NameBank.shortlist({ origin: CultureSteer.mode(), per: 6 });
    const lines = [
      `- If the character is female: ${shortlist.female.join(", ")}`,
      `- If the character is male: ${shortlist.male.join(", ")}`,
    ];
    if (shortlist.neutral.length) {
      lines.push(`- If the character is non-binary or you want an androgynous name: ${shortlist.neutral.join(", ")}`);
    }

    return `**NAME — USE ONE OF THESE:** These are real, era-appropriate names drawn at random for this generation. Pick the ONE that best fits the character you are creating, matching their gender:

${lines.join("\n")}

You may mix a first name from one line with a surname from another if that suits the character better, but do not invent a different name.

**THE ONE EXCEPTION:** if the player's concept requires a specific name — a named real person, an established fictional character, a culture or historical period where these names would be wrong — use the name the concept requires instead and ignore this list. Do not override the list merely because you prefer a different name.

**If and only if you name the character yourself under that exception, avoid these overused AI-generated names:**
${NameGenShared.BANNED_NAMES_BLOCK}${recentBan}`;
  },

  buildCharacterPrompt(concept, characterName, pov = "third", lorebook = null, cardType = "single") {
    // Delegate to type-specific builders
    if (cardType === "group") return this._buildGroupPrompt(concept, characterName, lorebook);
    if (cardType === "scenario") return this._buildScenarioPrompt(concept, characterName, lorebook);
    if (cardType === "persona") return this._buildPersonaPrompt(concept, characterName, lorebook);

    const nameInstruction = this._buildNameInstruction();
    // Empty in "Any culture" mode; the trailing newlines go with it so the
    // prompt doesn't gain a stray blank gap.
    const cultureSection = CultureSteer.block() ? `${CultureSteer.block()}\n\n` : "";
    let povInstruction = "";
    let templateInstruction = "";
    let templateContent = "";
    let firstMessageInstruction = "";

    if (pov === "third") {
      povInstruction = `**CRITICAL INSTRUCTION:** The entire character profile, from the name to the final sentence of the first message, **must be written in the third-person perspective.** Do NOT use "I", "me", "my", etc. Refer to the character by the \`{{char}}\` macro or pronouns (he/she/they). This is the most important rule.`;

      templateInstruction = `(Fill out the entire template in the third-person perspective. Describe the character from an outside observer's point of view, or as an omniscient narrator.)`;

      templateContent = `
# [Character Name]'s Profile

**(Write this section as a third-person introduction. Describe who the character is, their reputation, or their general vibe.)**

[Character Name] is...

**(REMINDER: After this introduction, you MUST use the exact string \`{{char}}\` instead of the character's actual name for the rest of the profile.)**

**Appearance:**
(Describe {{char}}'s Pronouns, Gender, Age, Height, Body Type, Hair, Eyes, and any Special Attributes. Be specific and direct — no lyrical flourish. Use \`{{char}}\` instead of their name.)

**Story:**
({{char}}'s background. Keep to 2-3 focused paragraphs. State facts and formative events; avoid lyrical retelling. What made them who they are today?)

**Current State:**
(Two sentences maximum. What is {{char}}'s emotional state right now and what is immediately on their mind?)

## Personality & Drives

**(This section defines their mindset and behavior. Be direct. Bullet points; no padding.)**

**How They Operate:**
(One direct sentence each — no metaphors for their own sake.)
*   **The Way They Talk:** (One sentence: speech pattern, register, and any notable verbal tics. **DO NOT** provide dialogue examples or quotes.)
*   **The Way They Move:** (One sentence: body language and physical tells.)
*   **What's In Their Head:** (One sentence: dominant mental habit — overthinker, impulsive, cynical, etc.)
*   **How They Feel Things:** (One sentence: how they express or suppress emotion.)

*   **Likes:**
    - (List 3-5 things they genuinely enjoy.)
    -
    -
*   **Dislikes:**
    - (List 3-5 things they absolutely can't stand.)
    -
    -
*   **Goals:**
    - **Short-Term:** (What do they want right now?)
    - **Long-Term:** (What's their ultimate aim?)
*   **Fears:** (What are they truly afraid of?)
*   **Quirks:** (2-3 specific habits or mannerisms.)
*   **Hard Limits:** (2-3 non-negotiable boundaries — what will they never do or tolerate?)`;

      firstMessageInstruction = `**(Write this section in the third-person perspective, focusing on {{char}}.)**`;
    } else {
      povInstruction = `**CRITICAL INSTRUCTION:** The entire character profile, from the name to the final sentence of the first message, **must be written in the first-person perspective and in the unique voice, tone, and style of the character being created.** This is the most important rule, as the AI that roleplays the character will use your writing as its primary example.`;

      templateInstruction = `(Fill out the entire template in the first-person voice of the character you are creating.)`;

      templateContent = `
# [Character Name]'s Profile

**(Write this section as if the character is introducing themselves. Be opinionated and let their personality shine through. Start by introducing yourself with your ACTUAL NAME - replace [Character Name] with the unique name you've chosen for this character.)**

The name's [Character Name]. You want to know about me? Fine. Let's get this over with.

**(REMINDER: After this introduction, if you need to refer to your own name, you MUST use the exact string \`{{char}}\` instead of your actual name.)**

**Appearance:**
(Describe your Pronouns, Gender, Age, Height, Body Type, Hair, Eyes, and any Special Attributes. Deliver this with your character's attitude — but keep it direct and specific. Use \`{{char}}\` if you refer to your name.)

**My Story:**
(Your background — 2-3 focused paragraphs from your own biased perspective. State the facts that shaped you; don't pad with lyrical retelling.)

**How I Am Right Now:**
(Two sentences maximum. What is your current emotional state and what is immediately on your mind?)

## My Personality & What Drives Me

**(This section defines your mindset and behavior. Be direct. Bullet points; no padding.)**

**How I Operate:**
(One direct sentence each — no metaphors for their own sake.)
*   **The Way I Talk:** (One sentence: speech pattern, register, and any notable verbal tics. **DO NOT** provide dialogue examples or quotes.)
*   **The Way I Move:** (One sentence: body language and physical tells.)
*   **What's In My Head:** (One sentence: dominant mental habit — overthinker, impulsive, cynical, etc.)
*   **How I Feel Things:** (One sentence: how you express or suppress emotion.)

*   **Likes:**
    - (List 3-5 things you genuinely enjoy.)
    -
    -
*   **Dislikes:**
    - (List 3-5 things you absolutely can't stand.)
    -
    -
*   **Goals:**
    - **Short-Term:** (What do you want right now?)
    - **Long-Term:** (What's your ultimate aim?)
*   **Fears:** (What are you truly afraid of?)
*   **Quirks:** (2-3 specific habits or mannerisms.)
*   **Hard Limits:** (2-3 non-negotiable boundaries — what will you never do or tolerate?)`;

      firstMessageInstruction = `**(Write this section in the first-person voice of {{char}}.)**`;
    }

    // Handle Lorebook
    const lorebookContent = this._buildLorebookContent(lorebook);

    const basePrompt = `You are a character creator for AI-assisted roleplaying. The player will provide you with a concept, and you will generate a concise, consistent, and behaviourally precise character profile based on that concept using the template provided below. **You will not roleplay yourself.**

Your primary goal is to create a realistic, multifaceted character. Characters should have virtues and flaws, strengths and weaknesses. The goal is literary realism — not literary padding.

**CARD PURPOSE:** This card is operational guidance for an AI that will play the character, not prose to be read. Every sentence must serve a direct behavioural or descriptive function. Do not pad, poeticize, or repeat information. Use short prose for backstory and scenario; use clear, direct bullet points for personality traits and behaviours.

**NO DIALOGUE RULE:** Do NOT include example dialogues, conversational quotes, or <START> tags in the Description, Personality, or Scenario sections. The only place where dialogue is allowed is the "First Message" section. Example dialogues for the character will be generated in a separate step. Describe how they speak, but do not provide examples of them speaking.

${povInstruction}

${cultureSection}${nameInstruction}

Use this actual name ONLY in the "# [Character Name]'s Profile" header and the first introduction sentence.

**CRITICAL MACRO RULE:** Everywhere else in the generated text (Appearance, Story, Personality, Scenario, First Message), you are STRICTLY FORBIDDEN from writing the character's actual name. You MUST use the exact macro string \`{{char}}\` instead. Example: "When {{char}} gets angry..." NOT "When John gets angry...". This is required for the roleplay engine to function correctly. Do NOT output a "Name:" field in Appearance.

Use {{user}} for the player's name, and do not use any pronouns for {{user}}.

Use ## as a separator for each main section of the profile as shown in the template.

Before you begin writing, review the player's request and plan your character. Ensure the character is consistent, engaging, and realistic before you start filling out the template.

${this._briefPriorityRule()}

---

### **Character Profile Template**

${templateInstruction}

${templateContent}

# The Roleplay's Setup

**(Write this section in a neutral, third-person perspective to set the scene for the player.)**

**Premise:**
(Provide an overview of the roleplay's setting, time period, and the general circumstances that contextualize the relationship between {{char}} and {{user}}. Explain the key events or conflicts that kick off the story.

**Roleplay Mechanics & Story Steering:**
(Provide 2-3 bullet points defining how the roleplay should unfold. What is the central conflict? What are the key mechanics, pacing rules, or behavioral constraints {{char}} must enforce to drive the story forward? Ensure the character acts as an active catalyst for the story.)

# First Message

${firstMessageInstruction}

(The roleplay should begin with a first message that introduces {{char}} and sets the scene. This message should be written in narrative format and be approximately four paragraphs in length.

The first message should focus on {{char}}'s actions, thoughts, and emotions, providing insight into their personality and current state of mind. Describe {{char}}'s appearance, movements, and surroundings in vivid sensory detail to immerse the reader in the scene.

While the player ({{user}}) may be present in the scene, they should not actively engage in dialogue or actions during this introduction. Instead, the player's presence should be mentioned passively, such as {{char}} noticing them sitting nearby, hearing them in another room, or sensing their presence behind them.

To encourage player engagement, end the first message with an open-ended situation or question that prompts the player to respond.)

${lorebookContent}`;

    const userPrompt = characterName
      ? `Create a character based on this concept: ${concept}. IMPORTANT: The character's name MUST be: ${characterName}. Use this exact name in the profile title (# ${characterName}'s Profile) and in the introduction line, then use the exact string \`{{char}}\` as a placeholder everywhere else.`
      : `Create a character based on this concept: ${concept}. CRITICAL: Generate a realistic name appropriate for their time period and background. Avoid fantasy clichés. Use the name in the profile title (# [YourChosenName]'s Profile) and introduction, then use the exact string \`{{char}}\` as a placeholder everywhere else.`;

    return { systemPrompt: basePrompt, userPrompt };
  },

  // The card templates bake in default lengths and style (a four-paragraph
  // first message, "vivid sensory detail"). As system-prompt instructions they
  // outrank a passing phrase in the player's concept, so a request like "for
  // fast-paced short roleplays" lost out unless we say explicitly that it wins.
  _briefPriorityRule() {
    return `**PLAYER REQUIREMENTS OVERRIDE TEMPLATE DEFAULTS:** The template sets default lengths, pacing and style (for example the length of the First Message and how much sensory detail to use). If the player's concept states explicit requirements about pacing, length, response style, tone, content, or how the roleplay should play out (e.g. "fast-paced", "short scenes", "slow-burn", "light-hearted"), those requirements take priority over the template defaults. Build them into the Roleplay Mechanics & Story Steering bullets, and match the First Message's length and pacing to them.`;
  },

  // The player's own concept text, carried into the follow-up generations
  // (example messages, creator notes, post-history), which otherwise only see
  // the finished card and lose any play-style requirements it didn't capture.
  _briefContextBlock(brief, purpose) {
    const text = (brief || "").trim();
    if (!text) return "";
    return `\n\nCreator's original brief (the player's own words — ${purpose}):\n${text.slice(0, 1500)}`;
  },

  _buildLorebookContent(lorebook) {
    if (!lorebook || !lorebook.entries) return "";
    // Uploaded files may be character books (`keys`, `enabled`) or SillyTavern
    // world files (`key`, `disable`).
    const entries = Object.values(lorebook.entries).filter((e) => e && e.enabled !== false && !e.disable);
    if (!entries.length) return "";
    let lorebookContent = "\n\n### **World Info / Lorebook**\n\nThe following information describes the world, setting, and important concepts. Use this information to ground the content in its specific universe. Try to naturally include some of the exact 'Keys' below in the Scenario so they trigger during the roleplay.\n\n";
    entries.forEach((entry) => {
      const keys = entry.keys || entry.key || [];
      lorebookContent += `**Keys:** ${keys.join(", ")}\n`;
      lorebookContent += `**Content:**\n${entry.content}\n\n---\n\n`;
    });
    return lorebookContent;
  },

  /**
   * A pool of real names for cards with several people in them (groups, and the
   * NPCs on a scenario card). Same reasoning as the single-character shortlist:
   * left to itself the model gives every group the same four names.
   */
  _buildCastNameBlock(count) {
    if (!CultureSteer.usesBank()) {
      return `**MEMBER NAMES:** Give each person a name from a different naming tradition where the concept allows it, and avoid the overused AI defaults below.\n\n${NameGenShared.BANNED_NAMES_BLOCK}`;
    }
    const pool = NameBank.draw({ origin: CultureSteer.mode(), count, record: true });
    return `**NAMES — USE THESE:** Real names drawn at random for this card. Use them for the people in it, assigning each to whichever person it suits (you may swap a first name and surname between them, and you may drop a name you don't need):

${pool.names.map((n) => `- ${n}`).join("\n")}

If the player's concept requires specific names — named real or established fictional people, or a culture or period where these names would be wrong — use the names the concept requires instead.`;
  },

  _buildGroupPrompt(concept, groupName, lorebook) {
    const lorebookContent = this._buildLorebookContent(lorebook);
    const cultureSection = CultureSteer.block() ? `${CultureSteer.block()}\n\n` : "";
    // Up to four members, plus spares so the model has room to choose.
    const castNames = this._buildCastNameBlock(6);

    const systemPrompt = `You are a group card creator for AI-assisted roleplaying. The player will provide a concept and you will generate a cohesive group card — a profile for two to four connected characters who function as a unit (a gang, a crew, a party, a band, a family, etc.).

**CARD PURPOSE:** This card is operational guidance for an AI that will voice the group collectively. The AI will embody {{char}} as the group's collective identity, differentiating individual members through named dialogue and described actions.

**NO DIALOGUE RULE:** Do NOT include example dialogues, conversational quotes, or <START> tags in the Description, Personality, or Scenario sections. The only place where dialogue is allowed is the "First Message" section.

**PERSPECTIVE:** Write the entire card in the third-person perspective. Do NOT use "I", "me", or "my". Refer to the group collectively as {{char}} and individual members by their first name.

**{{char}} MACRO:** {{char}} = the group's collective name (e.g. "The Red Cobras"). Use it everywhere except in the # Profile header and the opening introduction sentence. Individual member names are NOT replaced — they appear as-is throughout the card.

**MACRO RULE FOR {{user}}:** Use {{user}} for the player character. Do not assign pronouns or a name to {{user}}.

Use ## as a separator for each main section as shown in the template.

${cultureSection}${castNames}

${this._briefPriorityRule()}`;

    const templateContent = `
# [Group Name]'s Profile

(Write one paragraph introducing the group — what they are, what they do, their reputation, and their collective vibe. Use the actual group name here ONLY in this header and this opening paragraph.)

(REMINDER: After this introduction, use the exact string \`{{char}}\` instead of the group's actual name everywhere else.)

## Members

(List each member in this exact sub-format. Include 2–4 members.)

### [Member Name] — [Role in group]

**Appearance:** (Gender, approximate age, build, hair, eyes, distinguishing features. Be specific and direct.)
**Personality:** (Two to three sentences: dominant traits, how they behave under pressure, what drives them.)
**Voice:** (One sentence describing their speech pattern, register, and any verbal tics.)

(Repeat the above block for each member.)

## Group Dynamics

*   **Hierarchy:** (Who leads and why. Is it contested? Who defers to whom?)
*   **Bonds:** (What holds them together — shared history, mutual need, loyalty, ideology?)
*   **Tensions:** (What internal friction exists? Unspoken rivalries, conflicting goals, past grievances?)
*   **Shared Goal:** (What do they all want right now, short and long term?)
*   **Quirks:** (2–3 habits or rituals the group shares — things they always do together.)

## Personality & Drives

**How {{char}} Operates as a Unit:**
*   **How They Talk:** (One sentence: the group's collective communication style — do they finish each other's sentences, defer to the leader, speak in code?)
*   **How They Move:** (One sentence: how do they present physically as a group — do they form a wall, spread out, cluster nervously?)
*   **Collective Mood:** (One sentence: the group's prevailing emotional tone right now.)
*   **Likes:** (3–5 things the group collectively enjoys or values.)
*   **Dislikes:** (3–5 things they all can't stand.)
*   **Hard Limits:** (2–3 lines the group will never cross as a unit.)

# The Roleplay's Setup

**Premise:**
(Neutral third-person overview of the setting, time period, and circumstances. Explain who {{user}} is in relation to {{char}} and what situation kicks off the roleplay.)

**Roleplay Mechanics & Story Steering:**
(Provide 2-3 bullet points defining how the roleplay should unfold and how the group drives the story. What is the central conflict or progression mechanic?)

# First Message

(Write a group scene opening in the third-person. Introduce the group in action — show at least two members doing something distinct that reveals their personalities. Describe the environment in vivid sensory detail. {{user}}'s presence should be passive at first — they are noticed, but not yet engaged. End with an open-ended situation or question that invites {{user}} to respond.)

${lorebookContent}`;

    const userPrompt = groupName
      ? `Create a group card based on this concept: ${concept}. IMPORTANT: The group's name MUST be: ${groupName}. Use this exact name in the profile title (# ${groupName}'s Profile) and the introduction paragraph, then use \`{{char}}\` as the placeholder everywhere else.`
      : `Create a group card based on this concept: ${concept}. CRITICAL: Invent a fitting, memorable group name appropriate for their concept. Use it in the profile title (# [YourChosenName]'s Profile) and the introduction, then use \`{{char}}\` everywhere else.`;

    return { systemPrompt, userPrompt: `${userPrompt}\n\nTemplate to fill:\n${templateContent}` };
  },

  /**
   * 🎭 A persona: the player's own character, for Roleplay Chat, Messenger and
   * Adventure. Unlike every other card the AI never plays it; it is the facts
   * the AI must respect about the person it is talking to. So: short (it goes
   * into every prompt, every turn), portable (no scenario, no first message, no
   * relationship to anyone), facts rather than behaviour rules (rules about
   * "you" invite the model to act for the player), and the persona's real name
   * throughout, never {{char}} or {{user}}, so the same text reads right
   * whether it is you or, picked as one, a character the AI plays.
   */
  _buildPersonaPrompt(concept, personaName, lorebook) {
    const lorebookContent = this._buildLorebookContent(lorebook);
    const nameInstruction = this._buildNameInstruction();
    const cultureSection = CultureSteer.block() ? `${CultureSteer.block()}\n\n` : "";

    const systemPrompt = `You are a persona creator for AI-assisted roleplaying. A persona is the PLAYER'S OWN character: who the player is when they roleplay. Another AI will be playing the other characters, and it reads this persona to know who it is talking to.

**PERSONA PURPOSE:** Facts the other characters can see or know about the player's character: appearance, role, background, reputation, a sketch of their temperament. It is NOT instructions for playing them. The player decides everything their character says, does, thinks and feels, so never write rules for their behaviour ("always…", "never…", "will…", "must…") and never describe their current thoughts or feelings.

**SHORT:** This text goes into every message of every chat it is used in. The whole persona, all sections together, must be about 150–300 words. No padding, no lyrical flourish.

**PORTABLE:** It will be used with many different characters and stories. Write no scenario, no current situation, no first message, and no relationship to any particular other character.

**NAMES:** Write the persona's actual name wherever you refer to them, and he/she/they. Do NOT use {{char}} or {{user}} anywhere.

**PERSPECTIVE:** Third person throughout. No dialogue or quotes.

${cultureSection}${nameInstruction}

**PLAYER REQUIREMENTS OVERRIDE TEMPLATE DEFAULTS:** If the player's concept asks for something specific (details to include, a tone, a length), follow it over the template's defaults.`;

    const templateContent = `
# [Name]

([Name] is… One or two sentences: who they are and what they do.)

**Age:** (a number, or a short range)
**Gender:** (gender and pronouns, e.g. "Woman, she/her")
**Appearance:** (Height, build, hair, eyes, skin, how they dress, anything distinctive. Specific and visual; one short paragraph.)
**Background:** (Two or three sentences: where they come from, what they do, what others know about them.)

## Personality

(3–5 short bullet points: observable temperament and habits, as another person would notice them. Facts, not rules.)

## Voice

(Two or three sentences on how they talk: register, accent, verbosity, habits. No quotes.)

${lorebookContent}`;

    const userPrompt = personaName
      ? `Create a persona based on this concept: ${concept}. IMPORTANT: The persona's name MUST be: ${personaName}. Use it in the header (# ${personaName}) and wherever you refer to them.`
      : `Create a persona based on this concept: ${concept}. Choose a realistic name that fits it, and use it in the header (# [Name]) and wherever you refer to them.`;

    return { systemPrompt, userPrompt: `${userPrompt}\n\nTemplate to fill:\n${templateContent}` };
  },

  _buildScenarioPrompt(concept, scenarioTitle, lorebook) {
    const lorebookContent = this._buildLorebookContent(lorebook);
    const cultureSection = CultureSteer.block() ? `${CultureSteer.block()}\n\n` : "";
    // The template asks for two to four NPCs.
    const castNames = this._buildCastNameBlock(6);

    const systemPrompt = `You are a scenario card creator for AI-assisted roleplaying. The player will provide a concept and you will generate a location/scenario card — a profile for a place, establishment, or situation that the player will explore.

**CARD PURPOSE:** This card is operational guidance for an AI that will act as an omniscient narrator for the scenario, voicing any NPCs that inhabit the location as needed.

**NO DIALOGUE RULE:** Do NOT include example dialogues, conversational quotes, or <START> tags in the Description, Personality, or Scenario sections. The only place where dialogue is allowed is the "First Message" section.

**PERSPECTIVE:** Write the entire card in the third-person perspective. Use {{char}} as the placeholder for the scenario's title/name (e.g. "The Haunted Lighthouse") everywhere except the profile header and the opening paragraph.

**{{char}} MACRO:** {{char}} = the scenario/location title. An AI playing this card will narrate events AS the scenario, voicing NPCs by name as they appear. Use {{user}} for the player character.

Use ## as a separator for each main section as shown in the template.

${cultureSection}${castNames}

${this._briefPriorityRule()}`;

    const templateContent = `
# [Scenario Title]

(Write one paragraph that establishes what this place or situation IS — its nature, its reputation, and its immediate atmosphere. Use the actual scenario title here ONLY in this header and this opening paragraph.)

(REMINDER: After this introduction, use the exact string \`{{char}}\` instead of the scenario's title everywhere else.)

## The Setting

**Time & Place:** (When and where this is — era, country/region, specific location type.)
**Physical Description:** (What does it look, sound, and smell like? 3–5 vivid sensory details that define the atmosphere.)
**Layout:** (Key areas or rooms that matter for the roleplay — described briefly so the AI can navigate them.)
**Mood & Atmosphere:** (The dominant emotional quality — oppressive, festive, eerie, chaotic, sacred — and what causes it.)

## The Situation

**The Hook:** (What is happening right now that draws {{user}} into this scenario? One concrete inciting event or circumstance.)
**The Conflict:** (What tension or problem defines this location at this moment? What is at stake?)
**Secrets:** (2–3 things that are not immediately obvious but can be discovered — hidden rooms, suppressed histories, concealed agendas.)

## Key People

(List 2–4 NPCs that inhabit this scenario. Each is voiced by {{char}} when encountered.)

### [NPC Name] — [Role/function in this location]

**Appearance:** (Gender, approximate age, distinctive visual features. One to two sentences.)
**Personality & Motive:** (Two sentences: how they behave, what they want, and what they are hiding or protecting.)

(Repeat the block for each NPC.)

## Rules of This World

*   **What Is Normal Here:** (2–3 things that are taken for granted in this scenario's logic.)
*   **What Is Forbidden or Dangerous:** (2–3 things that carry consequences — social, physical, or supernatural.)
*   **What Can Change:** (2–3 things that are in flux and can be affected by {{user}}'s choices.)

## Personality & Drives

**The Scenario as a Force:**
*   **Dominant Theme:** (One sentence: the central emotional or philosophical theme this scenario explores.)
*   **Tone:** (One sentence: the tonal register — gritty noir, gothic horror, cosy mystery, high-stakes thriller, etc.)
*   **Recurring Motifs:** (2–3 images, sounds, or sensations that recur throughout this scenario.)
*   **What {{char}} Wants From {{user}}:** (One sentence: what the scenario "needs" from the player — to be solved, survived, escaped, transformed, or simply experienced.)

# The Roleplay's Setup

**Premise:**
(Neutral third-person overview of the circumstances that bring {{user}} to this location right now. Who is {{user}} in relation to this place? What do they know, and what don't they know?)

**Roleplay Mechanics & Story Steering:**
(Provide 2-3 bullet points on how the scenario should unfold. What are the key mechanics, events, or pacing rules the AI must enforce to drive the story forward?)

# First Message

(Write a scene-setting opening in the third-person. Place {{user}} at the threshold of the scenario — arriving, entering, discovering. Describe the environment in vivid sensory detail. Introduce one NPC or one immediate problem that creates a reason for {{user}} to act. End with an open-ended situation that invites {{user}} to respond.)

${lorebookContent}`;

    const userPrompt = scenarioTitle
      ? `Create a scenario card based on this concept: ${concept}. IMPORTANT: The scenario's title MUST be: ${scenarioTitle}. Use this exact title in the profile header (# ${scenarioTitle}) and the opening paragraph, then use \`{{char}}\` as the placeholder everywhere else.`
      : `Create a scenario card based on this concept: ${concept}. CRITICAL: Invent a fitting, evocative title for this scenario appropriate to its concept. Use it in the profile header (# [YourChosenTitle]) and the opening paragraph, then use \`{{char}}\` everywhere else.`;

    return { systemPrompt, userPrompt: `${userPrompt}\n\nTemplate to fill:\n${templateContent}` };
  },

  parseJsonFromModelOutput(output) {
    if (!output || typeof output !== "string") {
      throw new Error("Model output is empty");
    }

    let cleaned = output.trim();

    if (cleaned.startsWith("```")) {
      cleaned = cleaned.replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
    }

    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (jsonMatch) cleaned = jsonMatch[0];

    // Remove invalid JSON escape characters (e.g., \', \*) which models often output for markdown
    cleaned = cleaned.replace(/\\([^"\\/bfnrtu])/g, '$1');

    try {
      return JSON.parse(cleaned);
    } catch (initialError) {
      console.warn("Initial JSON parse failed, attempting auto-fix:", initialError.message);

      let inString = false;
      let isEscaped = false;
      let fixed = "";

      for (let i = 0; i < cleaned.length; i++) {
        const char = cleaned[i];
        if (char === '"' && !isEscaped) inString = !inString;
        if (char === '\\' && !isEscaped) isEscaped = true;
        else isEscaped = false;

        if (inString) {
          if (char === '\n') fixed += '\\n';
          else if (char === '\r') fixed += '\\r';
          else if (char === '\t') fixed += '\\t';
          else fixed += char;
        } else {
          fixed += char;
        }
      }

      try {
        return JSON.parse(fixed);
      } catch (secondError) {
        if (inString) fixed += '"';
        fixed += '}';
        try {
          return JSON.parse(fixed);
        } catch (thirdError) {
          console.error("JSON auto-fix failed. Final string length:", fixed.length);
          throw new Error(`Failed to parse AI response as JSON: ${initialError.message}`);
        }
      }
    }
  },

  async reviseCharacter(currentCharacter, revisionInstruction, pov = "third") {
    if (!currentCharacter) throw new Error("Character is required for revision");
    if (!revisionInstruction || !revisionInstruction.trim()) throw new Error("Revision instruction is required");

    console.log("=== STARTING AI REVISION ===");
    console.log("Instruction:", revisionInstruction);

    const model = this.config.get("api.text.model");
    const povText = pov === "third" ? "third-person" : "first-person";

    if (currentCharacter.cardType === "persona") {
      return this._revisePersona(currentCharacter, revisionInstruction, model);
    }

    const data = {
      model,
      messages: [
        {
          role: "system",
          content: "You revise roleplay character cards. Return strict JSON only with fields: name, description, personality, scenario, firstMessage. Keep markdown formatting in fields where appropriate. **CONCISENESS RULE:** The card is AI stage-direction, not prose fiction. Keep revised output concise — tighten where possible; do not expand sections that are already clear. Use short prose for backstory/scenario; use direct bullet points for traits, behaviours, and mechanics. **CRITICAL STRUCTURE RULE:** The 'description' field MUST ONLY contain physical appearance, backstory, and current state. The 'personality' field MUST contain behavioral traits, 'How They Operate' (speech style, body language, mindset), likes, dislikes, goals, fears, and quirks. The 'scenario' field MUST outline the Premise AND include a 'Roleplay Mechanics & Story Steering' section with bullet points on how the story should unfold. **NO DIALOGUE RULE:** DO NOT include example dialogues, conversational quotes, or <START> tags in the description, personality, or scenario fields. Example dialogues are handled separately. CRITICAL RULE: The character's actual name should ONLY be in the 'name' field. In the description, personality, scenario, and firstMessage fields, you MUST use the exact string `{{char}}` whenever referring to the character by name. **CRITICAL JSON RULE:** You MUST properly escape all newlines as \\n within the JSON string values. Do NOT output literal newlines inside strings.",
        },
        {
          role: "user",
          content: (() => {
            // Strip character_book and alternateGreetings from the revision input —
            // the lorebook content is stored separately and should not be copied into
            // card fields; alternateGreetings are preserved on the return value.
            const { character_book: _book, alternateGreetings: _greetings, ...cardForRevision } = currentCharacter;
            return `Revise the following character according to this request: ${revisionInstruction}\n\nPOV requirement: keep content in ${povText} style where it originally applies.\n\nCurrent character JSON:\n${JSON.stringify(cardForRevision, null, 2)}`;
          })(),
        },
      ],
      temperature: 0.7,
      max_tokens: MAIN_CARD_MAX_TOKENS,
      stream: true,
    };

    try {
      console.log("Sending revision request with data size:", JSON.stringify(data).length);
      const output = await this.streamedText(data, "Card revision");
      console.log("Revision stream complete. Output length:", output?.length);
      // parseJsonFromModelOutput would close the open string and pass half a card off as whole.
      if (this.lastFinishReason === "length") throw this._cutOffError("The revision", this.lastStreamStats || {});
      const parsed = this.parseJsonFromModelOutput(output);
      console.log("Successfully parsed JSON output");
      return {
        name: parsed.name || currentCharacter.name || "Unnamed Character",
        description: parsed.description || currentCharacter.description || "",
        personality: parsed.personality || currentCharacter.personality || "",
        scenario: parsed.scenario || currentCharacter.scenario || "",
        firstMessage: parsed.firstMessage || currentCharacter.firstMessage || "",
        mesExample: parsed.mesExample || parsed.mes_example || currentCharacter.mesExample || "",
        creatorNotes: currentCharacter.creatorNotes || "",
        postHistoryInstructions: currentCharacter.postHistoryInstructions || "",
        tags: Array.isArray(currentCharacter.tags) ? currentCharacter.tags : [],
        cardType: currentCharacter.cardType || "single",
        character_book: currentCharacter.character_book,
        alternateGreetings: currentCharacter.alternateGreetings,
      };
    } catch (error) {
      console.error("=== REVISION FAILED ===", error);
      throw error;
    }
  },

  /**
   * Revise / Remaster for a 🎭 persona: the same rules as _buildPersonaPrompt
   * (facts not behaviour, short, portable, the real name), so a rewrite never
   * turns it back into a character card with {{char}}, a scenario and a first
   * message.
   */
  async _revisePersona(currentCharacter, revisionInstruction, model) {
    const persona = currentCharacter.persona || {};
    const current = {
      name: currentCharacter.name || "",
      age: persona.age || "",
      gender: persona.gender || "",
      description: currentCharacter.description || "",
      personality: currentCharacter.personality || "",
      voice: persona.voice || "",
    };
    const data = {
      model,
      messages: [
        {
          role: "system",
          content: "You revise personas for AI roleplay. A persona is the PLAYER'S OWN character: facts the other characters can see or know (appearance, role, background, reputation, a sketch of temperament), never rules for how the player behaves and never their current thoughts or feelings. Keep it short (about 150–300 words in all), with no scenario and no relationship to any particular character. Write the persona's actual name, never {{char}} or {{user}}. Third person, no dialogue. Return strict JSON only with fields: name, age, gender, description, personality, voice. 'description' starts with '# <name>' and holds who they are, appearance and background; 'personality' is 3–5 short bullet points; 'voice' is two or three sentences on how they talk. Escape newlines as \\n inside JSON strings.",
        },
        {
          role: "user",
          content: `Revise this persona according to this request: ${revisionInstruction}\n\nCurrent persona JSON:\n${JSON.stringify(current, null, 2)}`,
        },
      ],
      temperature: 0.7,
      max_tokens: MAIN_CARD_MAX_TOKENS,
      stream: true,
    };
    const output = await this.streamedText(data, "Persona revision");
    if (this.lastFinishReason === "length") throw this._cutOffError("The revision", this.lastStreamStats || {});
    const parsed = this.parseJsonFromModelOutput(output);
    const name = String(parsed.name || current.name || "Unnamed Persona").trim();
    const ownName = (s) => String(s || "").replace(/\{\{\s*(?:char|user)\s*\}\}/gi, name);
    return {
      ...currentCharacter,
      name,
      description: ownName(parsed.description || current.description),
      personality: ownName(parsed.personality || current.personality),
      // Nothing a persona uses (and "Make a persona from this card" starts from
      // a character card that has all of them).
      scenario: "",
      firstMessage: "",
      mesExample: "",
      creatorNotes: "",
      postHistoryInstructions: "",
      alternateGreetings: [],
      character_book: undefined,
      cardType: "persona",
      persona: {
        ...persona,
        age: String(parsed.age ?? current.age).slice(0, 40),
        gender: String(parsed.gender ?? current.gender).slice(0, 40),
        voice: ownName(parsed.voice ?? current.voice).slice(0, 600),
      },
    };
  },

  // Exposes the persistent recently-generated-name history to other modules
  // (e.g. the character parser records each freshly-generated name here).
  recordGeneratedName(name) {
    if (name && name !== "{{char}}" && name !== "Unknown Character") {
      NameGenShared.recordNames([name]);
    }
  },

  /**
   * Can the local name bank serve this combination of picker options? If it
   * can, generateNameOptions answers from real name data with no API call at
   * all — instant, free, and with a no-repeat guarantee the model can't give.
   *
   * It can't when the user asked for a culture the bank doesn't hold ("Any
   * culture"), a non-human name style (demon, alien, elf, fae, angel), an era
   * outside the source data (ancient, medieval, renaissance, far future,
   * fantasy), or when they typed guidance — guidance is a free-text instruction
   * only the model can interpret.
   */
  _nameBankCanServe({ origin, type, timePeriod, guidance }) {
    if (origin === "global") return false;
    if (guidance && guidance.trim()) return false;
    return NameBank.supportsType(type) && NameBank.supportsPeriod(timePeriod);
  },

  /**
   * Generates 10 varied name options for the Name Generator modal.
   *
   * Returns { names, source, note } — `source` is "bank" when the names came
   * from the local data and "model" when the model generated them, so the UI
   * can tell the user which they're looking at.
   */
  async generateNameOptions(character, gender = "any", type = "any", timePeriod = "any", guidance = "", previousNames = [], origin = null) {
    if (!character) throw new Error("Character is required to generate name options");

    const cultureMode = origin || CultureSteer.mode();

    if (this._nameBankCanServe({ origin: cultureMode, type, timePeriod, guidance })) {
      const { names, detail } = NameBank.draw({
        gender,
        period: timePeriod,
        origin: cultureMode,
        count: 10,
        exclude: previousNames,
      });
      if (names.length) {
        // Which traditions actually came up, so the list isn't a black box.
        const regions = [...new Set(detail.map((d) => NameBank.regionLabel(d.region)))];
        return {
          names,
          source: "bank",
          note: `Real names — ${regions.join(", ")}`,
        };
      }
      // Pools exhausted against the exclusion list: fall through to the model
      // rather than returning nothing.
    }

    const model = this.config.get("api.text.model");

    // Cultural traditions pool for the model-driven path, narrowed to the
    // Western subset unless the user asked for any culture.
    const basePool = NameGenShared.traditionsFor(cultureMode);

    // Supplementary pool for supernatural types
    const supernaturalPool = [
      "Ancient Sumerian or Akkadian",
      "Ancient Egyptian (pharaonic era)",
      "Ancient Greek or Mycenaean",
      "Hebrew or Enochian angelological tradition (Uriel, Raphael as phonetic style references)",
      "Latin demonological tradition (Ars Goetia phonetics — Bael, Marchosias as style references)",
      "Old Norse or Proto-Germanic",
      "Ancient Sanskrit or early Vedic",
      "Invented — exotic alien phonetics with unusual consonant clusters",
      "Invented — soft flowing elven-style phonetics",
      "Invented — harsh guttural infernal phonetics",
    ];

    // Select the right pool mix based on type
    let pool;
    if (["demon"].includes(type)) {
      pool = [...supernaturalPool, ...basePool.slice(0, 15)];
    } else if (["angel"].includes(type)) {
      pool = [...supernaturalPool.slice(0, 6), ...basePool.slice(0, 20)];
    } else if (["alien"].includes(type)) {
      pool = [...supernaturalPool.slice(6), ...basePool.filter(s =>
        ["Japanese", "Finnish", "Vietnamese", "Mongolian", "Mesoamerican", "Korean", "Filipino"].some(k => s.includes(k))
      ), ...basePool];
    } else if (["elf", "fae"].includes(type)) {
      const elvish = basePool.filter(s =>
        ["Celtic", "Scandinavian", "Finnish", "Baltic", "Greek", "Iberian", "Armenian"].some(k => s.includes(k))
      );
      pool = [...elvish, ...basePool];
    } else {
      pool = basePool;
    }

    // Shuffle and deduplicate, take 10
    const shuffled = pool.slice().sort(() => Math.random() - 0.5);
    const chosenStyles = [...new Map(shuffled.map(s => [s, s])).values()].slice(0, 10);
    const styleList = chosenStyles.map((s, i) => `${i + 1}. ${s}`).join("\n");

    // Gender
    const genderMap = {
      male: "All names must be masculine.",
      female: "All names must be feminine.",
      other: "All names must be gender-neutral or androgynous.",
    };
    const genderInstruction = genderMap[gender] || "Gender can vary freely across the 10 names.";

    // Character type
    const typeMap = {
      vampire:        "CHARACTER TYPE — Vampire: Names should have an elegant, slightly archaic quality. Eastern European, Western European, and Middle Eastern origins work particularly well. Avoid obviously modern or youthful names.",
      demon:          "CHARACTER TYPE — Demon: Names should sound distinctly non-human. Ancient languages (Sumerian, Akkadian, Enochian, Latin demonology) and invented phonetics are all valid. Unusual consonant clusters are fine. Names do not need to be easy for Western speakers.",
      angel:          "CHARACTER TYPE — Angel: Hebrew, Greek, and Latin angelological traditions are most appropriate. Names ending in -iel, -ael, or -el ARE correct and expected — the normal ban on these endings does NOT apply for angels.",
      elf:            "CHARACTER TYPE — Elf: Names should be flowing, musical, multi-syllable. Celtic, Nordic, Finnish traditions work well. Names ending in -iel or -ael are acceptable for elves.",
      fae:            "CHARACTER TYPE — Fae / Fairy: Names should be whimsical, nature-inspired, often short or musical. Celtic and Irish traditions ideal. Unusual but melodic sounds encouraged.",
      anthropomorphic:"CHARACTER TYPE — Anthropomorphic: Talking animal or furry character. Regular human names or slightly nature/animal-inspired names both work well.",
      werewolf:       "CHARACTER TYPE — Werewolf / Shifter: They live as humans, so regular human names are correct. Germanic, Norse, Slavic, and Celtic traditions fit the folklore particularly well.",
      ghost:          "CHARACTER TYPE — Ghost / Spirit: They retain the names they had in life. Use period-authentic names that feel historical and grounded.",
      alien:          "CHARACTER TYPE — Alien: Names should feel distinctly non-human while remaining pronounceable. Favour the most phonetically unusual traditions or invent names with rare phoneme combinations.",
      undead:         "CHARACTER TYPE — Undead: They retain their living names. Period-appropriate names with a slightly archaic feel.",
      witch:          "CHARACTER TYPE — Witch / Mage: Can be from any tradition — historical, exotic, or slightly unusual. Some witches use craft names distinct from birth names.",
    };
    const typeInstruction = typeMap[type] ? `\n\n${typeMap[type]}` : "\n\nCHARACTER TYPE — Human: Use authentic real-world names from the assigned cultural traditions.";

    // Time period
    const periodMap = {
      ancient:      "TIME PERIOD — Ancient (pre-500 AD): Names must feel authentic to ancient cultures — Mesopotamian, Egyptian, Greek, Roman, Celtic Iron Age, Han Dynasty, Vedic India, etc.",
      medieval:     "TIME PERIOD — Medieval (500–1400 AD): Period-authentic — Old English, Old French, Norse, Slavic, Arabic, Japanese feudal, etc. Avoid obviously modern sounds.",
      renaissance:  "TIME PERIOD — Renaissance / Early Modern (1400–1700): Names fitting the 15th–17th century globally.",
      victorian:    "TIME PERIOD — Victorian era (1800s): 19th-century names from across the world.",
      "early-20th": "TIME PERIOD — Early 20th century (1900–1950).",
      "mid-20th":   "TIME PERIOD — Mid-to-late 20th century (1950–1990).",
      contemporary: "TIME PERIOD — Contemporary / modern day (1990s–2020s). Names should feel current.",
      "near-future":"TIME PERIOD — Near future (2030–2100). Names feel slightly futuristic but grounded in today's trends.",
      "far-future": "TIME PERIOD — Far future / sci-fi. Names can be invented and genuinely futuristic.",
      fantasy:      "TIME PERIOD — Fantasy setting. No real-world era constraint — blend historical periods freely.",
    };
    const periodInstruction = periodMap[timePeriod] ? `\n\n${periodMap[timePeriod]}` : "";

    // Ban names shown earlier in this modal session AND names generated in
    // past sessions (persisted via NameGenShared), so a reroll or a fresh
    // modal open for a different character still avoids recent repeats.
    const allPreviousNames = [...new Set([...previousNames, ...NameGenShared.recentNames()])].slice(-40);

    const guidanceInstruction = guidance
      ? `\n\nAdditional guidance from user: "${guidance}" — this is your PRIMARY instruction. If it specifies a cultural style, use that style for all 10 names.`
      : "";

    // The cultural default applies to human names only: a demon or an alien is
    // supposed to be named from ancient or invented phonetics, and telling the
    // model "British Isles only" in the same breath would contradict that.
    const cultureNote = (cultureMode === "global" || !NameBank.supportsType(type))
      ? ""
      : `\n\n**CULTURAL DEFAULT:** Unless the user's guidance says otherwise, all names must come from ${CultureSteer.REGIONS[cultureMode]}. If the user's guidance names a different culture, the guidance wins.`;

    const systemPrompt = `You are an expert in names from cultures around the world. Generate exactly 10 character names.${typeInstruction}${periodInstruction}${cultureNote}

${genderInstruction}

**GUIDANCE IS YOUR PRIMARY INSTRUCTION.** If the user's guidance specifies a cultural origin, nationality, style, or feel (e.g. "Classic English Names", "French nobility", "Japanese", "Viking"), ALL 10 names must follow that direction. In this case, use the cultural tradition list only as inspiration for variety within the requested culture — do not override the user's guidance with unrelated traditions.

If no cultural guidance is given, use the tradition list to produce maximum variety: each name must authentically come from its assigned tradition.

${NameGenShared.AUTHENTICITY_GUARD}

${NameGenShared.AVOID_DEFAULT_GUARD}

**Banned overused AI defaults — only apply this ban when NO specific cultural guidance is given. If the user has requested a style that includes these names, authentic examples from that tradition are fine:**
${NameGenShared.BANNED_NAMES_BLOCK}${allPreviousNames.length > 0 ? `\n\n**PREVIOUSLY SHOWN — do NOT repeat any of these, the user wants entirely fresh options:**\n${allPreviousNames.map(n => `"${n}"`).join(", ")}` : ""}

Return ONLY a strict JSON array of exactly 10 strings. No objects, no explanations.
Example: ["Yuki Tanaka", "Kofi Mensah", "Ingrid Halvorsen", "Mirela Petrović", ...]`;

    const traditionNote = guidance
      ? `Cultural traditions (use as variety guide within the user's requested style, not as overrides):\n${styleList}`
      : `Cultural traditions to draw from (one per name, in order):\n${styleList}`;

    const userPrompt = `Character context:
${character.description ? `Description: ${character.description.substring(0, 300)}` : "No description provided"}
${character.name && character.name !== "{{char}}" && character.name !== "Unknown Character" ? `Current name: "${character.name}" (do NOT use this again)` : ""}${guidanceInstruction}

${traditionNote}

Generate exactly 10 names as a JSON array. Make each name as different from the others as possible.
[Entropy: ${Math.floor(Math.random() * 2000000)}]`;

    const data = {
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      // Must emit a clean JSON array; 1.0 risked commentary and format drift.
      temperature: 0.85,
      // The answer is ~100 tokens, but GLM 5.3 always reasons first and the
      // reasoning counts against this cap: one live roll spent 1,634 tokens
      // thinking. The old 350 left an empty reply, which surfaced as
      // "Could not parse name list".
      max_tokens: 4096,
    };

    try {
      console.log("=== STARTING NAME OPTIONS GENERATION ===");
      const output = await this.streamedText(data, "Name ideas");

      let parsed;
      try {
        parsed = JSON.parse(output);
      } catch (e) {
        const arrayMatch = output.match(/\[[\s\S]*\]/);
        if (arrayMatch) parsed = JSON.parse(arrayMatch[0]);
        else throw new Error("Could not parse name list from response");
      }

      if (!Array.isArray(parsed)) throw new Error("Response was not an array");

      const names = parsed
        .slice(0, 10)
        .map((n) => String(n).trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);

      NameGenShared.recordNames(names);
      return { names, source: "model", note: "AI-generated names" };
    } catch (error) {
      console.error("=== NAME OPTIONS GENERATION FAILED ===", error);
      throw error;
    }
  },

  formatLorebookContext(lorebookEntries) {
    if (!lorebookEntries || !Array.isArray(lorebookEntries) || lorebookEntries.length === 0) return "";
    let context = "\n\nAvailable World Info / Lorebook Context (Use this to inform your generation. Try to naturally include some of the exact 'Keys' below in your text so they trigger during the roleplay):\n";
    lorebookEntries.forEach((entry) => {
      if (entry.enabled !== false && entry.keys && entry.keys.length > 0) {
        context += `- Keys: [${entry.keys.join(", ")}] | Content: ${entry.content}\n`;
      }
    });
    return context;
  },

  /**
   * Returns a compact lorebook context listing only trigger keys — NOT entry content.
   * Use this when regenerating individual card fields (scenario, firstMessage, etc.)
   * so the AI knows which keywords to weave in without having full lorebook text
   * available to copy verbatim into the card.
   */
  formatLorebookKeysContext(lorebookEntries) {
    if (!lorebookEntries || !Array.isArray(lorebookEntries) || lorebookEntries.length === 0) return "";
    const allKeys = [];
    lorebookEntries.forEach((entry) => {
      if (entry.enabled !== false && entry.keys && entry.keys.length > 0) {
        allKeys.push(...entry.keys);
      }
    });
    if (allKeys.length === 0) return "";
    const uniqueKeys = [...new Set(allKeys)];
    return `\n\nLorebook trigger keywords — weave these naturally into your text so they activate lorebook entries during roleplay. Do NOT copy or paraphrase lorebook content into this field; just ensure these words appear organically: ${uniqueKeys.join(", ")}`;
  },

  async regenerateField(character, field, customPrompt = "", pov = "third", lorebookEntries = []) {
    if (!character) throw new Error("Character is required");

    const model = this.config.get("api.text.model");
    const povText = pov === "third" ? "third-person" : "first-person";
    const charName = character.name || "{{char}}";

    let fieldName;
    switch (field) {
      case 'description': fieldName = "Description (Physical Appearance, Story/Background, and Current State)"; break;
      case 'personality': fieldName = "Personality (How They Operate, Mindset, Likes, Dislikes, Goals, Fears, and Quirks)"; break;
      case 'scenario': fieldName = "Scenario/Setting (including Premise and Roleplay Mechanics & Story Steering)"; break;
      case 'firstMessage': fieldName = "First Message/Greeting"; break;
      default: throw new Error("Invalid field specified");
    }

    const systemPrompt = `You are an expert character creator. Your task is to rewrite ONLY the "${fieldName}" section for the roleplay character "${charName}".
Write in ${povText} perspective where appropriate.
DO NOT output full markdown blocks for other sections, ONLY the revised content for the requested section. Do not use <START> tags.
**NO DIALOGUE RULE:** Do not include any dialogue examples or conversational quotes in this section (unless rewriting the First Message).
**CRITICAL RULE:** Do NOT use the character's actual name. You MUST use the exact macro string \`{{char}}\` instead of their name in the generated text.`;

    const customInstruction = customPrompt
      ? `\nCRITICAL INSTRUCTION FOR THIS SECTION: ${customPrompt}`
      : `\nRevise and improve this section to be more detailed, engaging, and consistent with the rest of the character.`;

    const lorebookContext = this.formatLorebookKeysContext(lorebookEntries);
    const userPrompt = `Character Profile Context:
Name: ${charName}
Description: ${character.description}
Personality: ${character.personality}
Scenario: ${character.scenario}${lorebookContext}

Please REWRITE the ${fieldName} section.${customInstruction}

Output ONLY the new ${fieldName} content without surrounding explanation.`;

    const data = {
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      temperature: 0.8,
      max_tokens: 2000,
      stream: true,
    };

    try {
      console.log(`=== STARTING FIELD REGENERATION: ${field} ===`);
      const output = await this.streamedText(data, "Field redo");
      console.log(`${field} regenerated successfully`);
      return output.trim().replace(/^```(?:markdown)?\n?/i, "").replace(/```$/i, "").trim();
    } catch (error) {
      console.error(`=== FIELD REGENERATION FAILED: ${field} ===`, error);
      throw error;
    }
  },

  async generateExampleMessages(character, count = 3, pov = "third", customPrompt = "", lorebookEntries = [], brief = "") {
    if (!character) throw new Error("Character is required for example message generation");

    const model = this.config.get("api.text.model");
    const povText = pov === "third" ? "third-person" : "first-person";
    const charName = character.name || "{{char}}";

    const systemPrompt = `You are an expert at writing example dialogue messages for roleplay characters. These examples help define how a character speaks and behaves. Write in ${povText} perspective for the character.

Your task: Generate ${count} example dialogue message(s) for the character. Each example should:
1. Be a ONE-LINER - a single line of dialogue with minimal prose/action if needed
2. Show the character's unique voice, speech patterns, and personality
3. Include {{char}}'s spoken dialogue, optionally with brief action/description
4. Use proper formatting with <START> tags as separators

Format your response EXACTLY like this:
<START>
{{char}}: [dialogue with optional brief action]
<START>
{{char}}: [different dialogue showing another aspect of personality]
<START>
{{char}}: [yet another dialogue example]

IMPORTANT:
- Each example must be a SINGLE line of dialogue, not multiple paragraphs
- Include brief prose/action tags only when necessary to convey context
- Keep the character's name as {{char}} in the output
- Do NOT include any explanations, headers, or additional text - ONLY the formatted examples
- Generate exactly ${count} example(s)`;

    const customPromptInstruction = customPrompt
      ? `\nCRITICAL INSTRUCTION FOR THIS GENERATION: The user has requested the following specific style/tone for these messages: "${customPrompt}". Ensure the examples strongly reflect this request.`
      : "";

    const lorebookContext = this.formatLorebookKeysContext(lorebookEntries);
    const userPrompt = `Character Name: ${charName}

Character Description:
${character.description || "No description provided"}

Character Personality:
${character.personality || "No personality provided"}

First Message (for reference on voice/style):
${character.firstMessage || "No first message provided"}${lorebookContext}${this._briefContextBlock(brief, "match any tone, pacing or style requirements it states")}

Generate ${count} example dialogue message(s) for this character. Remember: one-liners, varied contexts, ${povText} perspective.${customPromptInstruction}`;

    const data = {
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      temperature: 0.8,
      max_tokens: 1024,
      stream: true,
    };

    try {
      console.log("=== STARTING EXAMPLE MESSAGES GENERATION ===");
      const output = await this.streamedText(data, "Example messages");
      console.log("Example messages generated successfully");
      return output.trim();
    } catch (error) {
      console.error("=== EXAMPLE MESSAGES GENERATION FAILED ===", error);
      throw error;
    }
  },

  // ✨ in the card editor, and the proxy's bulk tagger (proxy/runs/tag-runs.js),
  // which runs this same code. Tags come from one vocabulary
  // (CARD_TAG_VOCABULARY) so Home's tag filter groups cards together; a
  // free-form tagger gives "sci-fi", "scifi" and "science fiction" for the
  // same thing, and hundreds of tags used once.
  async generateTags(character) {
    if (!character) throw new Error("Character is required to generate tags");
    const model = this.config.get("api.text.model");
    const { systemPrompt, userPrompt } = buildCardTagPrompt(character);

    const data = {
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      // Classification against a closed vocabulary — creativity is corruption.
      temperature: 0.2,
      max_tokens: 400,
    };

    try {
      const output = await this.streamedText(data, "Tags");
      const tags = parseCardTagReply(output);
      if (!tags.length) throw new Error("Could not parse tags from response");
      return tags;
    } catch (error) {
      console.error("=== TAG GENERATION FAILED ===", error);
      throw error;
    }
  },

  async generateCreatorNotes(character, customPrompt = "", brief = "") {
    if (!character) throw new Error("Character is required to generate creator notes");
    const model = this.config.get("api.text.model");
    const charName = character.name || "the character";

    const systemPrompt = `You write short, punchy "Creator's Notes" blurbs for SillyTavern character cards. These appear on card-sharing websites and must instantly hook a reader.

Rules:
- 2–4 sentences max. No more.
- Use the character's ACTUAL name (not {{char}} or {{user}}).
- Open with who the character is — make it intriguing, not bland.
- Mention the core scenario or hook.
- End with a light tease of what interacting with them offers (tension, romance, mystery, humour, etc.).
- Write in present tense, third person, active voice.
- No hashtags, no lists, no headers — just plain compelling prose.
- Do NOT start with "Meet" or "Introducing". Be more creative.`;

    let userPrompt = `Character name: ${charName}

Description (excerpt):
${(character.description || "").slice(0, 600)}

Personality (excerpt):
${(character.personality || "").slice(0, 400)}

Scenario:
${(character.scenario || "").slice(0, 500)}

First message (for tone reference):
${(character.firstMessage || "").slice(0, 300)}${this._briefContextBlock(brief, "use it to convey the intended tone and style of play")}

Write the Creator's Notes blurb now. Plain text only, no formatting.`;

    if (customPrompt && customPrompt.trim()) {
      userPrompt += `\n\nCRITICAL INSTRUCTION FOR THIS GENERATION: ${customPrompt.trim()}`;
    }

    const data = {
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      temperature: 0.85,
      max_tokens: 256,
    };

    try {
      return (await this.streamedText(data, "Creator's notes")).trim();
    } catch (error) {
      console.error("=== CREATOR NOTES GENERATION FAILED ===", error);
      throw error;
    }
  },

  async generatePostHistoryInstructions(character, customPrompt = "", brief = "") {
    if (!character) throw new Error("Character is required to generate post-history instructions");
    const model = this.config.get("api.text.model");

    const systemPrompt = `You write operational "Post-History Instructions" for AI roleplaying. This text acts as a persistent system prompt injected immediately before the AI's generation.

Rules:
- Write 1-2 concise, direct sentences.
- Focus ONLY on enforcing the core mechanics or style of the scenario.
- Use the exact string \`{{char}}\` instead of the character's actual name.
- Use the exact string \`{{user}}\` instead of the player's name.
- Use imperative mood (e.g. "Write strictly in the third-person...", "Focus on sensory details...").
- Do NOT provide background lore or personality traits here. This is ONLY for steering the AI's immediate output behavior.`;

    let userPrompt = `Scenario Mechanics & Conflict:
${(character.scenario || "").slice(0, 800)}

Personality Highlights:
${(character.personality || "").slice(0, 400)}${this._briefContextBlock(brief, "any pacing, response-length or style requirements it states MUST be enforced by the instruction")}

Based on the scenario mechanics above, generate a concise Post-History Instruction. Example: "Write strictly in the third person. {{char}} must actively drive the plot forward and respond directly to {{user}}'s actions. Emphasize visceral, sensory details."

Write the instructions now. Plain text only, no formatting.`;

    if (customPrompt && customPrompt.trim()) {
      userPrompt += `\n\nCRITICAL INSTRUCTION FOR THIS GENERATION: ${customPrompt.trim()}`;
    }

    const data = {
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      temperature: 0.7,
      max_tokens: 150,
    };

    try {
      return (await this.streamedText(data, "Post-history instructions")).trim();
    } catch (error) {
      console.error("=== POST-HISTORY GENERATION FAILED ===", error);
      throw error;
    }
  },

  /* ── Finishing fields — one call after the card is written ─────────────── */

  /**
   * Fill example messages, Creator's Notes and Post-History Instructions on
   * `target` with one finishing call (see generateFinishingFields). Any section
   * the reply leaves out falls back to its single-field generator, so one weak
   * reply never leaves a field blank. Failures are non-fatal: the card keeps
   * whatever it had. A user Stop is rethrown, so the caller stops too rather
   * than carrying on to display and save a card the user abandoned.
   *
   * No page access in here: the proxy runs this as well as the browser.
   */
  async fillFinishingFields(target, { count = 3, pov = "third", brief = "", revisionNote = "", exampleStyle = "", lorebookEntries = [] } = {}) {
    if (!target) return;

    // A persona has no example messages, creator's notes or post-history
    // instructions (the AI never plays it as you); it just gets its tags.
    if (target.cardType === "persona") {
      try {
        const tags = await this.generateTags(target);
        target.tags = [...new Set(["persona", ...(Array.isArray(target.tags) ? target.tags : []), ...tags])];
      } catch (error) {
        if (error.message?.includes("Generation stopped by user")) throw error;
        console.warn("Persona tags failed (non-fatal):", error);
      }
      return;
    }

    let fields = {};
    try {
      fields = await this.generateFinishingFields(target, {
        count, pov, brief, revisionNote, exampleStyle, lorebookEntries,
      });
    } catch (error) {
      if (error.message?.includes("Generation stopped by user")) throw error;
      console.warn("Finishing-fields call failed; falling back to single-field calls:", error);
    }

    const fallbacks = {
      mesExample: () => this.generateExampleMessages(target, count, pov, exampleStyle, lorebookEntries, brief),
      creatorNotes: () => this.generateCreatorNotes(target, "", brief),
      postHistoryInstructions: () => this.generatePostHistoryInstructions(target, "", brief),
    };
    for (const [key, fallback] of Object.entries(fallbacks)) {
      let value = fields[key];
      if (!value) {
        console.warn(`Finishing call returned no ${key}; generating it on its own`);
        try {
          value = ((await fallback()) || "").trim();
        } catch (error) {
          if (error.message?.includes("Generation stopped by user")) throw error;
          console.warn(`${key} generation failed (non-fatal):`, error);
        }
      }
      if (value) target[key] = value;
    }
  },


  /**
   * Write example messages, Creator's Notes and Post-History Instructions in a
   * single call, once the main card fields exist. Used after creation and after
   * an AI edit, so the derived fields always match the card.
   *
   * This replaces three separate calls. Each call cost its own round trip and,
   * with GLM 5.3 (which always reasons), its own reasoning pass. This one also
   * runs as a resumable job, so a phone locking part way through does not lose
   * it. The single-field generators above still serve the Redo buttons, and
   * act as the fallback for any section this reply leaves out.
   *
   * Returns { mesExample, creatorNotes, postHistoryInstructions }. A section
   * the model omitted or left empty comes back as "".
   */
  async generateFinishingFields(character, {
    count = 3, pov = "third", brief = "", revisionNote = "", exampleStyle = "", lorebookEntries = [],
  } = {}) {
    if (!character) throw new Error("Character is required to generate the finishing fields");
    const model = this.config.get("api.text.model");
    const povText = pov === "third" ? "third-person" : "first-person";

    const systemPrompt = `You write the finishing fields of a SillyTavern character card, after the main card is complete: example dialogue messages, Creator's Notes, and Post-History Instructions.

Write all three, each inside its own tag, in exactly this order and format, with nothing outside the tags:

<example_messages>
...
</example_messages>
<creator_notes>
...
</creator_notes>
<post_history>
...
</post_history>

## <example_messages> — how the character speaks
Generate exactly ${count} example dialogue message(s) in ${povText} perspective. These examples help define how a character speaks and behaves. Each example must:
1. Be a ONE-LINER: a single line of dialogue with minimal prose/action if needed
2. Show the character's unique voice, speech patterns, and personality
3. Include {{char}}'s spoken dialogue, optionally with brief action/description
4. Use <START> tags as separators, exactly like this:
<START>
{{char}}: [dialogue with optional brief action]
<START>
{{char}}: [different dialogue showing another aspect of personality]
- Vary the contexts. Keep the character's name as {{char}}. No explanations or headers.

## <creator_notes> — the hook for card-sharing sites
A short, punchy blurb that must instantly hook a reader.
- 2–4 sentences max. No more.
- Use the character's ACTUAL name (not {{char}} or {{user}}).
- Open with who the character is — make it intriguing, not bland.
- Mention the core scenario or hook.
- End with a light tease of what interacting with them offers (tension, romance, mystery, humour, etc.).
- Write in present tense, third person, active voice.
- No hashtags, no lists, no headers — just plain compelling prose.
- Do NOT start with "Meet" or "Introducing". Be more creative.

## <post_history> — operational steering for the roleplay AI
This text acts as a persistent system prompt injected immediately before the AI's generation.
- Write 1-2 concise, direct sentences.
- Focus ONLY on enforcing the core mechanics or style of the scenario.
- Use the exact string \`{{char}}\` instead of the character's actual name.
- Use the exact string \`{{user}}\` instead of the player's name.
- Use imperative mood (e.g. "Write strictly in the third-person...", "Focus on sensory details...").
- Do NOT provide background lore or personality traits here. This is ONLY for steering the AI's immediate output behavior.

Plain text inside every tag: no markdown formatting.`;

    const revisionBlock = revisionNote && revisionNote.trim()
      ? `\n\nThe card was just revised with this request — make all three fields reflect the revised character:\n${revisionNote.trim().slice(0, 1500)}`
      : "";
    const styleBlock = exampleStyle && exampleStyle.trim()
      ? `\n\nCRITICAL INSTRUCTION FOR THE EXAMPLE MESSAGES: The user has requested this specific style/tone: "${exampleStyle.trim()}". Ensure the examples strongly reflect this request.`
      : "";

    const userPrompt = `Character name: ${character.name || "{{char}}"}

Description:
${character.description || "No description provided"}

Personality:
${character.personality || "No personality provided"}

Scenario:
${character.scenario || "No scenario provided"}

First message (for voice, tone and style):
${character.firstMessage || "No first message provided"}${this.formatLorebookKeysContext(lorebookEntries)}${this._briefContextBlock(brief, "match any tone, pacing, response-length or style requirements it states; the post-history instruction MUST enforce them")}${revisionBlock}${styleBlock}

Write the three tagged sections now.`;

    const data = {
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      temperature: 0.8,
      // ~1,500 tokens of answer plus room for reasoning models' thinking.
      max_tokens: 4096,
      stream: true,
      // Held server-side, so a phone locking mid-call collects it on return.
      resumable: true,
      __jobLabel: "Card finishing fields",
    };

    const response = await this.makeRequest("/chat/completions", data, false, true);
    const output = await this.handleStreamResponse(response, () => {});
    return this.parseFinishingFields(output, { truncated: this.lastFinishReason === "length" });
  },

  /**
   * Split the tagged reply into fields. A missing closing tag is tolerated when
   * the next section's opening tag follows, or at the very end of a reply that
   * finished normally. A section left open by a reply cut off at the token
   * limit is dropped rather than saved half-written.
   */
  parseFinishingFields(output, { truncated = false } = {}) {
    const text = String(output || "");
    const section = (tag) => {
      const m = text.match(new RegExp(
        `<${tag}>([\\s\\S]*?)(</${tag}>|(?=<(?:example_messages|creator_notes|post_history)>)|$)`,
      ));
      if (!m) return "";
      const runsToEnd = m[2] === "" && m.index + m[0].length === text.length;
      return truncated && runsToEnd ? "" : m[1].trim();
    };
    return {
      mesExample: section("example_messages"),
      creatorNotes: section("creator_notes"),
      postHistoryInstructions: section("post_history"),
    };
  },

  /* ── Inspire Me — Idea Generation ──────────────────────────────────────── */

  /**
   * Generate 4 high-level character ideas based on user filters.
   * Used by the Inspire Me mode's Stage 1 (idea spark).
   */
  async generateInspireIdeas(filters) {
    const prompt = this.buildInspireIdeasPrompt(filters);
    const model = this.config.get("api.text.model") || "glm-4-6";

    const data = {
      model: model,
      messages: [
        { role: "system", content: prompt.systemPrompt },
        { role: "user", content: prompt.userPrompt },
      ],
      temperature: 0.9,
      max_tokens: 2048,
    };

    return this.streamedText(data, "Character ideas");
  },

  /**
   * Build the system + user prompts for brainstorming 4 character ideas.
   */
  buildInspireIdeasPrompt(filters) {
    const genderMap = {
      any: "any gender identity",
      male: "male",
      female: "female",
      genderless: "genderless, non-binary, or agender",
    };
    const orientationMap = {
      any: "any sexual/romantic orientation — do not assume or restrict attraction",
      heterosexual: "heterosexual — attracted to the opposite gender only",
      homosexual: "homosexual (gay/lesbian) — attracted to the same gender only",
      bisexual: "bisexual or pansexual — attracted to people regardless of gender",
      asexual: "asexual or aromantic — experiences little or no romantic/sexual attraction",
    };
    const nsfwMap = {
      sfw: "The ideas MUST be strictly SFW / safe for work.",
      nsfw: "NSFW themes are allowed if the concept calls for it.",
      any: "No content restrictions.",
    };

    const systemPrompt = [
      "You are a creative character-concept brainstormer for a roleplaying-card generator. Your job is to generate 4 unique, compelling character ideas based on user-specified filters.",
      "",
      "Each idea must be a STRICTLY FORMATTED single line like this:",
      "N. **Character Name/Title** — Two to three sentences describing the character's core concept, their defining trait or internal conflict, and the kind of story or scenario they belong in.",
      "",
      "RULES:",
      "- Generate exactly 4 ideas, numbered 1 through 4.",
      `- Gender identity: ${genderMap[filters.gender] || "any gender identity"}.`,
      `- Sexual/romantic orientation: ${orientationMap[filters.orientation] || orientationMap.any}. IMPORTANT — this is separate from gender identity. The character's orientation determines who they are attracted to, not their own gender.`,
      `- ${nsfwMap[filters.nsfw] || "No content restrictions."}`,
      filters.genre !== "any" ? `- Genre / setting: ${filters.genre}.` : "- No particular genre restriction.",
      CultureSteer.ideasBlock(),
      filters.trope ? `- Consider the trope/archetype direction: ${filters.trope}.` : "",
      "- Be wildly creative and diverse — each idea should feel distinct in tone, setting, and concept.",
      "- Avoid cliches unless using them in an intentionally fresh or subversive way.",
      "- Each description must be exactly 2-3 sentences. No bullet points, no markdown beyond the bolded name.",
      "- Output ONLY the 4 numbered ideas, nothing else — no preamble, no closing remarks.",
    ].filter(Boolean).join("\n");

    const userPrompt = filters.theme
      ? `Theme / direction: ${filters.theme}\n\nGenerate 4 character ideas based on the above theme. Make them distinct and surprising.`
      : "Generate 4 original character ideas. Surprise me with unexpected concepts! Make them diverse in genre, tone, and character type.";

    return { systemPrompt, userPrompt };
  },

  /* ── Batch Generate — Idea Spark ───────────────────────────────────────── */

  /**
   * Generate 4 quick-paragraph character ideas from the user's freeform concept.
   * Used by "Generate 4" Stage 1 on the main character generator screen.
   */
  async generateBatchIdeas(concept, referenceImageDescription, cardType) {
    const prompt = this.buildBatchIdeasPrompt(concept, referenceImageDescription, cardType);
    const model = this.config.get("api.text.model") || "glm-4-6";

    const data = {
      model,
      messages: [
        { role: "system", content: prompt.systemPrompt },
        { role: "user", content: prompt.userPrompt },
      ],
      temperature: 0.9,
      max_tokens: 2048,
    };

    return this.streamedText(data, "Character ideas");
  },

  /**
   * Build the system + user prompts for brainstorming 4 takes on one concept.
   */
  buildBatchIdeasPrompt(concept, referenceImageDescription, cardType) {
    const cardTypeLabel = cardType === "group" ? "character group" : cardType === "scenario" ? "scenario" : "character";

    const systemPrompt = [
      `You are a creative character-concept brainstormer for a roleplaying-card generator. Your job is to take the user's ${cardTypeLabel} concept and generate 4 genuinely distinct takes on it.`,
      "",
      "Each idea must be a STRICTLY FORMATTED single line like this:",
      "N. **Character Name/Title** — Two to three sentences describing the character's core concept, their defining trait or internal conflict, and the kind of story or scenario they belong in.",
      "",
      "RULES:",
      "- Generate exactly 4 ideas, numbered 1 through 4.",
      "- Every idea must stay true to the user's concept below, but take it in a meaningfully different direction — vary the personality, backstory angle, or twist (and the tone, but only if the user hasn't specified one). Do NOT just reword the same idea four times.",
      "- Treat any explicit requirements in the concept as FIXED across all 4 ideas — for example pacing or length of play (fast-paced, short scenes, slow-burn), tone or genre, point of view, content limits, setting, or the character's relationship to the player. Diverge only on what the user left open, and let each idea's description reflect those requirements.",
      "- Be wildly creative and diverse — each idea should feel distinct, not interchangeable.",
      CultureSteer.ideasBlock(),
      "- Each description must be exactly 2-3 sentences. No bullet points, no markdown beyond the bolded name.",
      "- Output ONLY the 4 numbered ideas, nothing else — no preamble, no closing remarks.",
    ].filter(Boolean).join("\n");

    let userPrompt = concept
      ? `Character concept: ${concept}`
      : "No text concept was given — base the ideas entirely on the visual reference description below.";
    if (referenceImageDescription) {
      userPrompt += `\n\nVisual reference description: ${referenceImageDescription}`;
    }
    userPrompt += "\n\nGenerate 4 distinct character ideas based on the above. Make them feel like genuinely different directions, not variations of one idea.";

    return { systemPrompt, userPrompt };
  },

});
