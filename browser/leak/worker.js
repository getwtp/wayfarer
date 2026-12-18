// The worker a corpus case starts, so the corpus can read a worker global's own
// idea of where it lives. A classic worker on purpose: no module URL of its own
// to confuse the reading.
postMessage({ href: self.location.href, origin: self.location.origin });
