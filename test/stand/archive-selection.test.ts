const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
const { readReleaseArchives } = require('../../base/release-origin.js');

test('выбирает локальные архивы или повторно использует bootstrap Node при загрузке', async (t) => {
  const node = Buffer.from('synthetic node');
  const playwright = Buffer.from('synthetic playwright');
  const url = 'https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.1.tgz';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    calls.push(String(input));
    if (String(input) === url) return new Response(playwright);
    if (String(input) === 'https://nodejs.org/dist/v26.13.1/node-v26.13.1-darwin-arm64.tar.gz')
      return new Response(node);
    throw new Error('unexpected network request');
  });
  const read = async (name: string, limit: number) => {
    calls.push(name);
    const bytes = name === 'node' ? node : name === 'playwrightCore' ? playwright : undefined;
    assert.ok(bytes && bytes.length <= limit);
    return bytes;
  };
  const expected = { node, nodeArchive: 'node-v26.13.1-darwin-arm64.tar.gz', playwright };
  assert.deepEqual(await readReleaseArchives('26.13.1', '1.64.1', url, read), expected);
  assert.deepEqual(calls.splice(0), ['node', 'playwrightCore']);
  assert.deepEqual(await readReleaseArchives('26.13.1', '1.64.1', url, undefined, read), expected);
  assert.deepEqual(calls.splice(0), ['node', url]);
  assert.deepEqual(await readReleaseArchives('26.13.1', '1.64.1', url), expected);
  assert.deepEqual(calls, [
    'https://nodejs.org/dist/v26.13.1/node-v26.13.1-darwin-arm64.tar.gz',
    url,
  ]);
});
