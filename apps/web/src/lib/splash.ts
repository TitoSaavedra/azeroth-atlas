import { log } from "./log";

/** Id of the splash element in `index.html`. */
const SPLASH_ID = "splash";

/**
 * Fade out the CSS splash and remove it from the DOM once the fade has finished. Calling it again does nothing.
 *
 * @remarks The fade duration comes from the splash CSS. Under reduced motion the transition is `none`, so the
 * element is removed at once.
 */
export function hideSplash(): void {
  const splash = document.getElementById(SPLASH_ID);
  if (!splash || splash.classList.contains("is-hidden")) {
    return;
  }
  splash.classList.add("is-hidden");
  const remove = (): void => {
    splash.remove();
    log.debug("splash removed");
  };
  splash.addEventListener("transitionend", remove, { once: true });
  // Fallback in case no transition runs (reduced motion, or the element is not rendered yet).
  window.setTimeout(remove, 450);
}
