import { describe, expect, it } from "vitest";
import { isInOverlayPortal } from "./portal";

describe("isInOverlayPortal", () => {
  it("recognises Radix menu and dialog portals", () => {
    const menu = document.createElement("div");
    menu.setAttribute("data-radix-popper-content-wrapper", "");
    const menuItem = document.createElement("button");
    menu.append(menuItem);
    document.body.append(menu);

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    const dialogButton = document.createElement("button");
    dialog.append(dialogButton);
    document.body.append(dialog);

    expect(isInOverlayPortal(menuItem)).toBe(true);
    expect(isInOverlayPortal(dialogButton)).toBe(true);
  });

  it("does not treat ordinary drawer content as a portal", () => {
    const aside = document.createElement("aside");
    const button = document.createElement("button");
    aside.append(button);
    document.body.append(aside);

    expect(isInOverlayPortal(button)).toBe(false);
    expect(isInOverlayPortal(null)).toBe(false);
  });
});
