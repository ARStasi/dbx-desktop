type Call<T> = PromiseLike<T> & { cancel: () => unknown };

// Release the upstream read only when the last consumer leaves. Consumers
// discard late completions by token and no completed result is cached here.
export function sharedRequest<T>() {
  const active = new Map<string, { request: Call<T>; users: number }>();
  return (key: string, start: () => Call<T>) => {
    let entry = active.get(key);
    if (!entry) {
      const request = start();
      entry = { request, users: 0 };
      active.set(key, entry);
      const cleanup = () => {
        if (active.get(key) === entry) active.delete(key);
      };
      request.then(cleanup, cleanup);
    }
    const shared = entry;
    shared.users++;
    let released = false;
    const cancel = () => {
      if (released || active.get(key) !== shared) return;
      released = true;
      if (--shared.users === 0) {
        active.delete(key);
        void shared.request.cancel();
      }
    };
    return Object.assign(
      Promise.resolve(shared.request).then((x) => x),
      { cancel },
    );
  };
}
