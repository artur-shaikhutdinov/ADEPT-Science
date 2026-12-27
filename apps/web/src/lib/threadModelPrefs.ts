import type { ReasoningEffort, SpeedMode } from "../components/ModelPicker.tsx";

/** The agent and the model that the user has chosen in a chat. */
export type ThreadModelPref = {
  harnessId: string;
  modelPin: string;
  reasoning: ReasoningEffort;
  speed: SpeedMode;
};

const THREAD_MODEL_PREFS_KEY = "adept.threadModelPrefs.v1";
/** The last choice in any chat: what the window starts with. */
export const LAST_CHOICE = "__last__";

export function loadThreadModelPrefs(): Record<string, ThreadModelPref> {
  try {
    const raw = localStorage.getItem(THREAD_MODEL_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function saveThreadModelPref(key: string, pref: ThreadModelPref) {
  try {
    const all = loadThreadModelPrefs();
    all[key] = pref;
    all[LAST_CHOICE] = pref;
    localStorage.setItem(THREAD_MODEL_PREFS_KEY, JSON.stringify(all));
  } catch {
    // The choice holds until the window is closed.
  }
}
