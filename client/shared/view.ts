// Ephemeral restore point shared by desktop shells. No text, draft, input
// value or device data can follow the user across a destroyed web view.
export interface Place {
  page: 'home' | 'history' | 'preferences';
  scroll: number;
}

export function place(input: unknown): Place | undefined {
  if (!input || typeof input !== 'object' || !('page' in input) || !('scroll' in input)) return;
  if (input.page !== 'home' && input.page !== 'history' && input.page !== 'preferences') return;
  if (typeof input.scroll !== 'number' || !Number.isInteger(input.scroll) || input.scroll < 0 || input.scroll > 100000) return;
  return { page: input.page, scroll: input.scroll };
}

export interface WindowControls {
  resume(): Promise<Place | undefined>;
  remember(view: Place): void;
  interactive(): void;
  visibility(listener: (open: boolean) => void): () => void;
}
