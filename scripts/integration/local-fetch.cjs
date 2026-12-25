'use strict';

// The Next 16 webpack dev server checks npm dist-tags even with telemetry
// disabled. Install only in that disposable Node process, after npm CI.
const request = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const { protocol, hostname } = new URL(input?.url ?? input);
  if (protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(hostname)) {
    throw new Error('Only loopback HTTP is available in the fixture.');
  }
  return request(input, { ...init, redirect: 'error' });
};
