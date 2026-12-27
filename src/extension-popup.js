import {
  DEFAULTS,
  DNR_RULESET_ID,
  LANGUAGE_PRESETS,
  STORAGE_KEY,
  normalizeBlockedLangs,
} from "./config.js";

const PRESET_CODES = new Set(LANGUAGE_PRESETS.map((p) => p.code));
let settings = { ...DEFAULTS, blockedLangs: [] };

const chipsContainer = document.getElementById("lang-chips");
const customInput = document.getElementById("custom-langs");
const langCountBadge = document.getElementById("lang-count");
const clearLangsBtn = document.getElementById("clear-langs-btn");
const seenCountLabel = document.getElementById("seen-count-label");
const clearSeenBtn = document.getElementById("clear-seen-btn");

function buildLanguageChips() {
  if (!chipsContainer) return;
  chipsContainer.innerHTML = "";
  for (const preset of LANGUAGE_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ct-chip";
    btn.dataset.lang = preset.code;
    btn.title = `Block ${preset.name} (${preset.code})`;
    btn.textContent = preset.label;
    btn.setAttribute("aria-pressed", "false");
    btn.addEventListener("click", () => toggleLanguage(preset.code));
    chipsContainer.appendChild(btn);
  }
}

function toggleLanguage(code) {
  const blocked = new Set(normalizeBlockedLangs(settings.blockedLangs));
  if (blocked.has(code)) {
    blocked.delete(code);
  } else {
    blocked.add(code);
  }
  settings = { ...settings, blockedLangs: [...blocked] };
  renderLanguages();
  save();
}

function renderLanguages() {
  const blocked = normalizeBlockedLangs(settings.blockedLangs);
  const blockedSet = new Set(blocked);

  if (chipsContainer) {
    for (const btn of chipsContainer.querySelectorAll(".ct-chip")) {
      const active = blockedSet.has(btn.dataset.lang);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  if (customInput && document.activeElement !== customInput) {
    const customCodes = blocked.filter((c) => !PRESET_CODES.has(c));
    customInput.value = customCodes.join(", ");
  }

  if (langCountBadge) {
    langCountBadge.textContent = String(blocked.length);
    langCountBadge.hidden = blocked.length === 0;
  }
  if (clearLangsBtn) {
    clearLangsBtn.hidden = blocked.length === 0;
  }
}

function renderUI() {
  for (const radio of document.querySelectorAll('input[name="theme"]')) {
    radio.checked = radio.value === (settings.theme || "dim");
  }
  for (const input of document.querySelectorAll('input[type="checkbox"][data-key]')) {
    const key = input.dataset.key;
    input.checked = Boolean(settings[key]);
  }
  renderLanguages();
}

function syncPrivacyRuleset(enabled) {
  try {
    chrome.declarativeNetRequest?.updateEnabledRulesets?.(
      enabled
        ? { enableRulesetIds: [DNR_RULESET_ID] }
        : { disableRulesetIds: [DNR_RULESET_ID] }
    );
  } catch {}
}

function save() {
  chrome.storage.sync.set({ [STORAGE_KEY]: settings });
  syncPrivacyRuleset(Boolean(settings.strictPrivacy));
}

function queryActiveXTab(msg, cb) {
  try {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs?.[0];
      if (!tab?.id || !/^https:\/\/(?:x|twitter)\.com\//.test(tab.url || "")) {
        cb?.(null);
        return;
      }
      chrome.tabs.sendMessage(tab.id, msg, (res) => {
        if (chrome.runtime.lastError) {
          cb?.(null);
          return;
        }
        cb?.(res);
      });
    });
  } catch {
    cb?.(null);
  }
}

function refreshSeenCount() {
  queryActiveXTab({ type: "CT_GET_SEEN_COUNT" }, (res) => {
    if (!seenCountLabel) return;
    if (res && typeof res.count === "number") {
      seenCountLabel.textContent = `${res.count} seen posts remembered`;
    } else {
      seenCountLabel.textContent = "Seen memory active on For You";
    }
  });
}

buildLanguageChips();

chrome.storage.sync.get(STORAGE_KEY, (res) => {
  if (!chrome.runtime.lastError && res && res[STORAGE_KEY]) {
    settings = {
      ...DEFAULTS,
      ...res[STORAGE_KEY],
      blockedLangs: normalizeBlockedLangs(res[STORAGE_KEY].blockedLangs),
    };
  }
  renderUI();
  refreshSeenCount();
});

for (const radio of document.querySelectorAll('input[name="theme"]')) {
  radio.addEventListener("change", () => {
    if (radio.checked) {
      settings = { ...settings, theme: radio.value };
      save();
    }
  });
}

for (const input of document.querySelectorAll('input[type="checkbox"][data-key]')) {
  input.addEventListener("change", () => {
    const key = input.dataset.key;
    settings = { ...settings, [key]: input.checked };
    save();
  });
}

let customTimer = null;
customInput?.addEventListener("input", () => {
  clearTimeout(customTimer);
  customTimer = setTimeout(() => {
    const presetSelected = normalizeBlockedLangs(settings.blockedLangs).filter((c) =>
      PRESET_CODES.has(c)
    );
    const customSelected = normalizeBlockedLangs(customInput.value);
    settings = {
      ...settings,
      blockedLangs: normalizeBlockedLangs([...presetSelected, ...customSelected]),
    };
    renderLanguages();
    save();
  }, 220);
});

clearLangsBtn?.addEventListener("click", () => {
  settings = { ...settings, blockedLangs: [] };
  if (customInput) customInput.value = "";
  renderLanguages();
  save();
});

clearSeenBtn?.addEventListener("click", () => {
  try {
    chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] }, (tabs) => {
      if (chrome.runtime.lastError) {
        if (seenCountLabel) seenCountLabel.textContent = "Open x.com to clear seen memory";
        return;
      }
      const list = Array.isArray(tabs) ? tabs.filter((t) => t?.id) : [];
      if (list.length === 0) {
        if (seenCountLabel) seenCountLabel.textContent = "Open x.com to clear seen memory";
        return;
      }
      let cleared = false;
      let remaining = list.length;
      for (const tab of list) {
        chrome.tabs.sendMessage(tab.id, { type: "CT_CLEAR_SEEN" }, (res) => {
          if (!chrome.runtime.lastError && res?.ok) cleared = true;
          remaining--;
          if (remaining === 0 && seenCountLabel) {
            seenCountLabel.textContent = cleared
              ? "0 seen posts remembered"
              : "Reload x.com tab to clear seen memory";
          }
        });
      }
    });
  } catch {
    queryActiveXTab({ type: "CT_CLEAR_SEEN" }, (res) => {
      if (seenCountLabel) {
        seenCountLabel.textContent = res?.ok
          ? "0 seen posts remembered"
          : "Open x.com to clear seen memory";
      }
    });
  }
});

document.getElementById("reset-btn")?.addEventListener("click", () => {
  settings = { ...DEFAULTS, blockedLangs: [] };
  if (customInput) customInput.value = "";
  renderUI();
  save();
});
