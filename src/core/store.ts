/**
 * Minimal reactive state store.
 *
 * Usage:
 *   const store = createStore({ count: 0 });
 *   const unsub = store.subscribe((state) => console.log(state.count));
 *   store.set({ count: 1 });
 *   store.get().count; // 1
 */

type Listener<T> = (state: T) => void;

export interface Store<T> {
  get(): T;
  set(partial: Partial<T>): void;
  subscribe(listener: Listener<T>): () => void;
}

export function createStore<T extends Record<string, unknown>>(
  initialState: T,
): Store<T> {
  let state = { ...initialState };
  const listeners = new Set<Listener<T>>();

  function get(): T {
    return state;
  }

  function set(partial: Partial<T>): void {
    state = { ...state, ...partial };
    for (const listener of listeners) {
      listener(state);
    }
  }

  function subscribe(listener: Listener<T>): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return { get, set, subscribe };
}
