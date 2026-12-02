/* Business boundary for the parallel UI. Legacy globals remain outside this module. */
(function () {
  'use strict';

  const emptySnapshot = Object.freeze({
    schedule: Object.freeze({ status: 'idle', count: null, items: Object.freeze([]) }),
    study: Object.freeze({ status: 'idle', count: null, items: Object.freeze([]) }),
    notice: Object.freeze({ status: 'idle', count: null, items: Object.freeze([]) }),
    me: Object.freeze({ status: 'idle', profile: null }),
  });

  let snapshot = emptySnapshot;
  const listeners = new Set();

  function read() {
    return snapshot;
  }

  function update(next) {
    snapshot = Object.freeze({ ...snapshot, ...next });
    listeners.forEach((listener) => listener(snapshot));
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  window.DongyouNextData = Object.freeze({
    read,
    update,
    subscribe,
  });
}());
