/**
 * controls.js - extra buttons for MapLibre's top-right control column.
 *
 * `ButtonGroupControl` is a MapLibre "IControl": one group of icon buttons
 * styled like the zoom (+ / -) and compass buttons it sits below. The icons
 * are fixed inline SVG strings defined here (no user or server text ever
 * goes into innerHTML).
 */

const SVG_OPEN =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';

export const ICONS = {
  // gear
  settings:
    SVG_OPEN +
    '<circle cx="12" cy="12" r="3"/>' +
    '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>' +
    "</svg>",

  // arrow leaving a door: back to the dashboard
  exit:
    SVG_OPEN +
    '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>' +
    '<polyline points="16 17 21 12 16 7"/>' +
    '<line x1="21" y1="12" x2="9" y2="12"/>' +
    "</svg>",

  // circled "i"
  info:
    SVG_OPEN +
    '<circle cx="12" cy="12" r="10"/>' +
    '<line x1="12" y1="16" x2="12" y2="12"/>' +
    '<line x1="12" y1="8" x2="12.01" y2="8"/>' +
    "</svg>"
};

/**
 * One group of icon buttons.
 *
 * @example
 *   const control = new ButtonGroupControl([
 *     { id: "settings-button", title: "Settings", icon: ICONS.settings, onClick: () => ... }
 *   ]);
 *   map.addControl(control, "top-right");
 *   control.button("settings-button").disabled = true;
 */
export class ButtonGroupControl {
  /**
   * @param {{id: string, title: string, icon: string, onClick: () => void,
   *          disabled?: boolean}[]} buttons
   */
  constructor(buttons) {
    this._specs = buttons;
    this._buttons = new Map();
    this._container = null;
  }

  onAdd() {
    this._container = document.createElement("div");
    this._container.className = "maplibregl-ctrl maplibregl-ctrl-group";

    for (const spec of this._specs) {
      const button = document.createElement("button");
      button.type = "button";
      button.id = spec.id;
      button.className = "ta-ctrl-button";
      button.title = spec.title;
      button.setAttribute("aria-label", spec.title);
      button.setAttribute("aria-pressed", "false");
      button.disabled = Boolean(spec.disabled);
      button.innerHTML = spec.icon; // fixed SVG from ICONS above
      button.addEventListener("click", spec.onClick);

      this._container.append(button);
      this._buttons.set(spec.id, button);
    }

    return this._container;
  }

  onRemove() {
    this._container.remove();
    this._container = null;
    this._buttons.clear();
  }

  /** The <button> element with this id (after the control was added). */
  button(id) {
    return this._buttons.get(id);
  }
}
