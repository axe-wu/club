import { describe, expect, it, vi } from "vite-plus/test";

import { createClubSwipeableController } from "./clubSwipeableController";

function makeRow() {
  return { close: vi.fn() };
}

describe("createClubSwipeableController", () => {
  it("closes the previous row as soon as another row starts dragging or opens", () => {
    const controller = createClubSwipeableController();
    const rowA = makeRow();
    const rowB = makeRow();

    controller.onWillOpen(rowA);
    controller.onOpenStartDrag(rowB);
    expect(rowA.close).toHaveBeenCalledTimes(1);

    controller.onWillOpen(rowB);
    expect(rowB.close).not.toHaveBeenCalled();

    controller.close();
    expect(rowB.close).toHaveBeenCalledTimes(1);
  });

  it("closes the open row on outside touch, suppresses only the immediate row press, and lets inside touches pass through", () => {
    const controller = createClubSwipeableController();
    const rowA = makeRow();

    controller.onWillOpen(rowA);

    // 触摸已展开行内部（操作按钮或行内容）时放行，不提前收起
    controller.markTouchInsideRow(rowA);
    controller.handleContainerTouchStart();
    expect(rowA.close).not.toHaveBeenCalled();
    expect(controller.consumeRowPressSuppression()).toBe(false);

    // 触摸页面其他区域或其他行时自动收起，并抑制紧接着落到其他行上的误触跳转
    const rowB = makeRow();
    controller.markTouchInsideRow(rowB);
    controller.handleContainerTouchStart();
    expect(rowA.close).toHaveBeenCalledTimes(1);
    expect(controller.consumeRowPressSuppression()).toBe(true);
    expect(controller.consumeRowPressSuppression()).toBe(false);

    // 点空白区收起后（未消费），下一次正常点击另一行绝不被旧标记误吞
    controller.onWillOpen(rowB);
    controller.handleContainerTouchStart();
    expect(rowB.close).toHaveBeenCalledTimes(1);
    controller.handleContainerTouchStart();
    expect(controller.consumeRowPressSuppression()).toBe(false);
  });

  it("does not suppress row press when a row was only partially dragged and never opened", () => {
    const controller = createClubSwipeableController();
    const rowA = makeRow();

    controller.onOpenStartDrag(rowA);
    controller.handleContainerTouchStart();
    expect(rowA.close).toHaveBeenCalledTimes(1);
    expect(controller.consumeRowPressSuppression()).toBe(false);
  });
});
