/**
 * The primary buttons a person sees on the screen itself, not inside an open dialog. A dialog is
 * its own view with its own primary button (Design README, Colour: "one primary button per view").
 */
export function screenPrimaryButtons(root: ParentNode = document): Element[] {
  return [...root.querySelectorAll('.ivu-btn-primary')].filter(
    (el) => !el.closest('[role="dialog"], dialog'),
  );
}
