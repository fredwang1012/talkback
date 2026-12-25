/** Hold Space to talk (works while reading, to interrupt). The key-up goes to whichever window has the focus, so a hold
 * also ends when this one loses it or is hidden; without that the microphone would stay open. Returns the clean-up. */
export function holdSpaceToTalk(down: () => void, up: () => void): () => void {
  let held = false;
  const typing = (e: KeyboardEvent) => ["SELECT", "INPUT", "TEXTAREA", "BUTTON"].includes((e.target as HTMLElement).tagName);
  const press = (e: KeyboardEvent) => {
    if (e.code !== "Space" || e.repeat || typing(e)) return;
    e.preventDefault();
    if (!held) { held = true; down(); }
  };
  const release = () => {
    if (!held) return;
    held = false;
    up();
  };
  const keyUp = (e: KeyboardEvent) => {
    if (e.code !== "Space" || !held) return;
    e.preventDefault();
    release();
  };
  const hidden = () => { if (document.visibilityState === "hidden") release(); };
  window.addEventListener("keydown", press);
  window.addEventListener("keyup", keyUp);
  window.addEventListener("blur", release);
  document.addEventListener("visibilitychange", hidden);
  return () => {
    window.removeEventListener("keydown", press);
    window.removeEventListener("keyup", keyUp);
    window.removeEventListener("blur", release);
    document.removeEventListener("visibilitychange", hidden);
  };
}
