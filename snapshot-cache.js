// Shared by all modern sessions. Reservations and leases are charged synchronously.
const processLimit = 64 * 1024 * 1024;
const leaseBytes = 64;
const retained = new Map();
let processBytes = 0;

const fits = (used, increment, limit) => Number.isSafeInteger(increment) && increment >= 0 && increment <= limit - used;

export function snapshotCache(limit, ttl, now = Date.now) {
  const entries = new Map();
  let bytes = 0;
  let peakBytes = 0;
  let active = true;

  function charge(delta) {
    bytes += delta;
    processBytes += delta;
    peakBytes = Math.max(peakBytes, bytes);
  }

  function remove(entry) {
    if (entry.retained) {
      retained.delete(entry);
      if (entries.get(entry.snapshot.pathKey) === entry) entries.delete(entry.snapshot.pathKey);
      entry.retained = false;
    }
    if (!entry.refs && entry.bytes) {
      charge(-entry.bytes);
      entry.bytes = 0;
    }
  }

  function expire() {
    for (const entry of retained.keys()) {
      if (!entry.refs && entry.expires <= entry.now()) entry.remove(entry);
    }
  }

  function sharedCapacity(requested) {
    let available = processLimit - processBytes;
    for (const entry of retained.keys()) {
      if (available >= requested) break;
      if (entry.remove !== remove && !entry.refs) available += entry.bytes;
    }
    return available;
  }

  function canReserve(amount) {
    return active && fits(bytes, amount, limit) && amount <= sharedCapacity(amount);
  }

  function reserveBytes(amount) {
    if (!canReserve(amount)) return false;
    for (const entry of retained.keys()) {
      if (fits(processBytes, amount, processLimit)) break;
      if (entry.remove !== remove && !entry.refs) entry.remove(entry);
    }
    charge(amount);
    return true;
  }

  function lease(entry) {
    entry.refs++;
    if (!reserveBytes(leaseBytes)) {
      entry.refs--;
      return null;
    }
    if (entry.retained) {
      retained.delete(entry);
      retained.set(entry, true);
      entry.expires = now() + ttl;
    }
    let leasedEntry = entry;
    const view = {
      release() {
        if (!leasedEntry) return;
        const current = leasedEntry;
        leasedEntry = null;
        current.refs--;
        charge(-leaseBytes);
        if (!current.retained) remove(current);
      },
    };
    for (const key of Object.keys(entry.snapshot)) {
      Object.defineProperty(view, key, {
        enumerable: true,
        get() {
          if (!leasedEntry) throw new Error('snapshot lease released');
          return leasedEntry.snapshot[key];
        },
      });
    }
    return Object.freeze(view);
  }

  function reserve(amount) {
    if (!reserveBytes(amount)) return null;
    let reserved = amount;
    let closed = false;
    function release() {
      if (closed) return;
      closed = true;
      charge(-reserved);
    }
    return {
      resize(next) {
        if (closed || !active || !fits(0, next, Number.MAX_SAFE_INTEGER)) return false;
        const delta = next - reserved;
        if (delta > 0 && !reserveBytes(delta)) return false;
        if (delta < 0) charge(delta);
        reserved = next;
        return true;
      },
      release,
      publish(snapshot, size) {
        if (closed || !active || !fits(0, size, reserved - leaseBytes)) return null;
        const prior = entries.get(snapshot.pathKey);
        const entry = { snapshot, bytes: size, refs: 0, expires: now() + ttl, retained: true, now, remove };
        // Keep the old allocation until the new lease has been acquired.
        charge(size - reserved);
        closed = true;
        const acquired = lease(entry);
        if (!acquired) {
          remove(entry);
          return null;
        }
        if (prior) remove(prior);
        entries.set(snapshot.pathKey, entry);
        retained.set(entry, true);
        return acquired;
      },
    };
  }

  return {
    get bytes() { return bytes; },
    get peakBytes() { return peakBytes; },
    get processBytes() { return processBytes; },
    get workspaceCapacity() {
      const local = limit - bytes;
      return active ? Math.min(local, sharedCapacity(local)) : 0;
    },
    reserve,
    canReserve,
    expire,
    acquire(key, version, generation) {
      const entry = entries.get(key);
      if (!active || !entry || entry.snapshot.version !== version || entry.snapshot.generation !== generation) return null;
      if (!entry.refs && entry.expires <= now()) {
        remove(entry);
        return null;
      }
      return lease(entry);
    },
    drop(key) {
      const entry = entries.get(key);
      if (entry) remove(entry);
    },
    prune(keys) {
      for (const [key, entry] of entries) if (!keys.has(key)) remove(entry);
    },
    close() {
      active = false;
      for (const entry of entries.values()) remove(entry);
    },
  };
}
