import { observeResize } from "~/lib/observeResize";
import { restingComposerControlsFit } from "../composerFooterLayout";
import { useLayoutEffect, useRef, useState } from "react";

export function useRestingComposerControlsLayout(host: HTMLDivElement | null) {
  const [controls, setControls] = useState<HTMLDivElement | null>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const attachControls = (element: HTMLDivElement | null) => {
    controlsRef.current = element;
    setControls(element);
  };
  const [controlsVisible, setControlsVisible] = useState(true);

  const measure = () => {
    if (!host || !controls) return;
    const picker = controls.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
    const leadingControl =
      picker ?? controls.querySelector<HTMLElement>("[data-chat-provider-unavailable]");
    if (!leadingControl) return;
    const hostStyle = getComputedStyle(host);
    const controlStyle = getComputedStyle(leadingControl);
    const hostWidth =
      host.clientWidth -
      (Number.parseFloat(hostStyle.paddingInlineStart) || 0) -
      (Number.parseFloat(hostStyle.paddingInlineEnd) || 0);
    const minimumWidth =
      (picker
        ? Number.parseFloat(controlStyle.minWidth) || 0
        : leadingControl.getBoundingClientRect().width) +
      (Number.parseFloat(controlStyle.marginInlineStart) || 0) +
      (Number.parseFloat(controlStyle.marginInlineEnd) || 0);
    setControlsVisible((wasVisible) =>
      restingComposerControlsFit(hostWidth, minimumWidth, wasVisible),
    );
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes control resize, DOM mutations and font loading to measure which controls fit
  useLayoutEffect(() => {
    if (!host || !controls) return;
    let stopObserving = () => {};
    const observeControls = () => {
      stopObserving();
      stopObserving = observeResize(
        [
          host,
          controls,
          ...controls.querySelectorAll<HTMLElement>(
            "[data-chat-provider-model-picker], [data-chat-provider-unavailable]",
          ),
        ],
        measure,
      );
      measure();
    };
    observeControls();
    const mutations = new MutationObserver(observeControls);
    mutations.observe(controls, { childList: true, subtree: true, characterData: true });
    document.fonts.addEventListener("loadingdone", measure);
    return () => {
      stopObserving();
      mutations.disconnect();
      document.fonts.removeEventListener("loadingdone", measure);
    };
  }, [host, controls, measure]);

  return {
    controlsRef,
    attachControls,
    controlsVisible,
  };
}
