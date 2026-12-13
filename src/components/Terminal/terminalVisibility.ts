export function hasDisplayNoneAncestor(element: HTMLElement): boolean {
  let current: HTMLElement | null = element;
  while (current) {
    if (current.style.display === 'none') return true;
    current = current.parentElement;
  }
  return false;
}
