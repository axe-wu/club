export interface SwipeableCloseable {
  close(): void;
}

export interface ClubSwipeableController<T extends SwipeableCloseable = SwipeableCloseable> {
  readonly onOpenStartDrag: (methods: T) => void;
  readonly onWillOpen: (methods: T) => void;
  readonly onWillClose: (methods: T) => void;
  readonly onClose: (methods: T) => void;
  readonly markTouchInsideRow: (methods: T | null) => void;
  readonly handleContainerTouchStart: () => void;
  readonly consumeRowPressSuppression: () => boolean;
  readonly close: () => void;
}

/**
 * 列表级左滑操作栏互斥与自动收起控制器：
 * - 同一列表同时最多展开 1 行（拉新行立刻收旧行）；
 * - 点击已展开行以外的任意区域自动平滑收起，并抑制紧接着落到其他行上的误触跳转；
 * - 点击已展开行自身（操作按钮或行内容）时放行，不提前拦截。
 */
export function createClubSwipeableController<
  T extends SwipeableCloseable = SwipeableCloseable,
>(): ClubSwipeableController<T> {
  let active: T | null = null;
  let opened: T | null = null;
  let touchedInsideActive = false;
  let suppressNextRowPress = false;

  const close = () => {
    const target = active ?? opened;
    active = null;
    opened = null;
    touchedInsideActive = false;
    suppressNextRowPress = false;
    target?.close();
  };

  return {
    onOpenStartDrag(methods) {
      if (active !== null && active !== methods) {
        active.close();
      }
      if (opened !== null && opened !== methods && opened !== active) {
        opened.close();
      }
      active = methods;
      if (opened !== methods) {
        opened = null;
      }
      suppressNextRowPress = false;
    },
    onWillOpen(methods) {
      if (active !== null && active !== methods) {
        active.close();
      }
      if (opened !== null && opened !== methods && opened !== active) {
        opened.close();
      }
      active = methods;
      opened = methods;
      suppressNextRowPress = false;
    },
    onWillClose(methods) {
      if (opened === methods) opened = null;
      if (active === methods) active = null;
    },
    onClose(methods) {
      if (opened === methods) opened = null;
      if (active === methods) active = null;
    },
    markTouchInsideRow(methods) {
      if (methods !== null && (methods === active || methods === opened)) {
        touchedInsideActive = true;
      }
    },
    handleContainerTouchStart() {
      suppressNextRowPress = false;
      if (touchedInsideActive) {
        touchedInsideActive = false;
        return;
      }
      const target = active ?? opened;
      if (target === null) return;
      const wasOpen = opened !== null;
      active = null;
      opened = null;
      target.close();
      if (wasOpen) {
        suppressNextRowPress = true;
      }
    },
    consumeRowPressSuppression() {
      if (!suppressNextRowPress) return false;
      suppressNextRowPress = false;
      return true;
    },
    close,
  };
}
