import { DOCUMENT } from "@angular/common";
import { DestroyRef, inject, signal, type Signal } from "@angular/core";

export function injectMobileView(): Signal<boolean> {
  const query = inject(DOCUMENT).defaultView?.matchMedia?.("(max-width: 640px)");
  const mobile = signal(query?.matches ?? false);
  const onChange = (event: MediaQueryListEvent): void => mobile.set(event.matches);
  query?.addEventListener("change", onChange);
  inject(DestroyRef).onDestroy(() => query?.removeEventListener("change", onChange));
  return mobile.asReadonly();
}