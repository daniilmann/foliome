const assert = require('node:assert/strict');
const test = require('node:test');
const { stand, scope, instruction, owner } = require('./support/preparation.ts');
const {
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');

function errorCode(response: any) {
  assert.equal(response.result?.isError, true);
  return response.result.content[0].text;
}

function snapshotFrom(response: any) {
  assert.equal(response.result?.isError, undefined);
  return response.result.content
    .filter((part: any) => part.type === 'text')
    .map((part: any) => {
      try {
        return JSON.parse(part.text);
      } catch {
        return null;
      }
    })
    .find((value: any) => value && Number.isSafeInteger(value.snapshot));
}

function assertNativeLoginEvidence(sends: { method: string; params?: Record<string, unknown> }[]) {
  const capture = sends.findLastIndex(({ method }) => method === 'DOMSnapshot.captureSnapshot');
  assert.ok(capture >= 0);
  const cleanup = ({ method, params }: (typeof sends)[number]) =>
    method === 'Page.removeScriptToEvaluateOnNewDocument' ||
    method === 'Runtime.removeBinding' ||
    (method === 'Runtime.evaluate' && params?.expression === 'globalThis.__foliomeLogin?.stop()');
  assert.equal(sends.slice(0, capture).some(cleanup), false);
  assert.equal(sends.slice(capture + 1).every(cleanup), true);
}

async function waitForManualLogin(collector: {
  loginObservations(): { manualInputSeen: boolean };
}) {
  const deadline = performance.now() + 5_000;
  while (!collector.loginObservations().manualInputSeen) {
    assert.ok(performance.now() < deadline, 'manual login observation was not delivered');
    await delay(20);
  }
}

test(
  'отказывает до открытия и после ручного входа проверяет первое задание по каналу первый нумерованный фильтрованный снимок и переход к readText без доступа к секретам',
  { timeout: 60_000 },
  async () => {
    await stand(async ({ runtime, connect, login, db, secret, sends }: any) => {
      const client = await connect();
      assert.equal(errorCode(await client.call('current_task')), 'session-unavailable');
      assert.equal(errorCode(await client.call('snapshot')), 'session-unavailable');
      await runtime.open();
      assert.equal(errorCode(await client.call('current_task')), 'session-unavailable');
      await login();
      assertNativeLoginEvidence(sends);
      const task = await client.call('current_task');
      assert.deepEqual(JSON.parse(task.result.content[0].text), {
        type: 'preparation',
        sourceId: scope.sourceId,
        instruction,
      });
      const result = await client.call('snapshot');
      const snapshot = snapshotFrom(result);
      assert.equal(snapshot.snapshot, 1);
      assert.ok(!JSON.stringify(result).includes(secret));
      const image = result.result.content.find((part: any) => part.type === 'image');
      assert.equal(image?.mimeType, 'image/png');
      assert.deepEqual(
        Buffer.from(image.data, 'base64').subarray(0, 8),
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      );
      const target = snapshot.elements.find((element: any) =>
        element.text.includes('Synthetic visible text'),
      );
      assert.ok(target?.n > 0);
      const read = await client.call('readText', {
        snapshotNumber: snapshot.snapshot,
        nodeNumber: target.n,
      });
      assert.ok(read.result.content.some((part: any) => part.text === 'Synthetic visible text'));
      assert.equal(snapshotFrom(read).snapshot, 2);
      assert.ok(!JSON.stringify(read).includes(secret));
      const verdict = db
        .prepare(
          'SELECT snapshot_number, node_number, decision, reason FROM action_verdicts ORDER BY id DESC LIMIT 1',
        )
        .get();
      assert.deepEqual(
        { ...verdict },
        { snapshot_number: 1, node_number: target.n, decision: 'allowed', reason: 'allowed' },
      );
      assert.equal(
        db.prepare('SELECT status FROM action_outcomes ORDER BY verdict_id DESC LIMIT 1').get()
          .status,
        'ok',
      );
      assert.ok(!JSON.stringify(db.prepare('SELECT * FROM text_snapshots').all()).includes(secret));
    });
  },
);

test(
  'сохраняет подготовку при активном поле входа и продолжает после завершения входа',
  { timeout: 60_000 },
  async () => {
    await stand(async (fixture: any) => {
      await fixture.runtime.open();
      const page = fixture.sourcePage();
      await page
        .locator('input[type="password"][aria-label="Synthetic password"]')
        .pressSequentially(fixture.secret);
      const collector = fixture.collector();
      await waitForManualLogin(collector);
      const loginStep = { ok: false, code: 'login-step' };
      assert.deepEqual(await fixture.runtime.observeSnapshot(), loginStep);

      assert.equal(await collector.finishLoginObservation(), 'login-pending');
      assert.deepEqual(await fixture.runtime.observeSnapshot(), loginStep);
      assert.equal(fixture.sourcePage(), page);

      const childUrl = new URL('/synthetic-hidden', page.url()).href;
      await page.route(childUrl, (route: import('playwright-core').Route) =>
        route.fulfill({ contentType: 'text/html', body: '<input type="password">' }),
      );
      const navigated = page.waitForEvent('framenavigated', {
        predicate: (frame: import('playwright-core').Frame) => frame.url() === childUrl,
      });
      await page.locator('body').evaluate((body: HTMLElement, url: string) => {
        const iframe = document.createElement('iframe');
        iframe.style.display = 'none';
        iframe.src = url;
        body.append(iframe);
      }, childUrl);
      await navigated;
      fixture.clearSends();
      await fixture.login();
      assertNativeLoginEvidence(fixture.sends);
      assert.equal((await fixture.runtime.observeSnapshot()).ok, true);
    });
  },
);

test(
  'нативный DOMSnapshot Chrome проверяет активный код, закрытый компонент и наблюдаемый открытый редактор',
  { timeout: 60_000 },
  async () => {
    const { prepareDomCollector } =
      require('../../core/adapters/browser/collect-dom.ts') as typeof import('../../core/adapters/browser/collect-dom.ts');
    await stand(async (fixture: any) => {
      await fixture.runtime.open();
      const context: import('playwright-core').BrowserContext = fixture.sourcePage().context();
      const origin = 'https://cabinet.invalid';
      for (const [state, markup] of [
        ['code', '<input autocomplete="one-time-code">'],
        [
          'closed',
          `<div id="example"></div><script>
          document.getElementById('example').attachShadow({ mode: 'closed' }).innerHTML = '<p>Synthetic text</p>';
        </script>`,
        ],
        [
          'open-editor',
          `<div id="example"><span>SyntheticProjection</span></div><script>
          document.getElementById('example').attachShadow({ mode: 'open' }).innerHTML =
            '<div contenteditable="true">SyntheticShadowValue<slot></slot></div>';
        </script>`,
        ],
      ]) {
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        const methods: string[] = [];
        const collector = await prepareDomCollector(
          {
            async send(method, params) {
              methods.push(method);
              // Bypass only the early verdicts in this fixture to exercise the
              // final check against the actual Chrome response.
              if (method === 'DOM.getDocument' && state !== 'open-editor') return { root: {} };
              const response: unknown = await cdp.send(
                method as Parameters<typeof cdp.send>[0],
                params,
              );
              if (
                method === 'Runtime.evaluate' &&
                String(params?.expression).endsWith('?.loginActive() : null')
              ) {
                if (!response || typeof response !== 'object' || !('result' in response))
                  throw new Error('missing synthetic preflight response');
                assert.deepEqual(response.result, { type: 'boolean', value: state === 'code' });
                return { result: { value: false } };
              }
              return response;
            },
            on: cdp.on.bind(cdp),
            off: cdp.off.bind(cdp),
            detach: cdp.detach.bind(cdp),
          },
          { sourceHost: 'cabinet.invalid' },
        );
        try {
          const address = `${origin}/native/${state}`;
          await page.route(address, (route) =>
            route.fulfill({
              contentType: 'text/html',
              body: `<input id="manual" type="password">${markup}`,
            }),
          );
          await page.goto(address);
          const input = page.locator('#manual');
          await input.pressSequentially('synthetic');
          await waitForManualLogin(collector);
          await input.evaluate((field) => field.remove());
          if (state === 'open-editor') {
            assert.equal(await collector.finishLoginObservation(), 'finished');
            assert.equal(
              collector.eventAddress(`${origin}/SyntheticShadowValue/SyntheticProjection`).path,
              '/[секрет]/SyntheticProjection',
            );
          } else {
            await assert.rejects(collector.finishLoginObservation(), { message: 'internal' });
          }
          assert.equal(methods.at(-1), 'DOMSnapshot.captureSnapshot');
        } finally {
          await collector.close();
          await page.close();
        }
      }
    });
  },
);

test(
  'закрывает окно и отказывает старому и новому соединениям пока исполнитель работает',
  { timeout: 60_000 },
  async () => {
    await stand(
      async ({
        runtime,
        connect,
        login,
        sourcePage,
        ownerPage,
        closing,
        delayClose,
        releaseClose,
        executorRunning,
      }: any) => {
        await runtime.open();
        await login();
        const old = await connect();
        assert.ok((await old.call('current_task')).result.content);
        delayClose();
        const closed = runtime.closeSource();
        await closing.promise;
        assert.equal(executorRunning(), true);
        assert.equal(errorCode(await old.call('current_task')), 'session-unavailable');
        const fresh = await connect();
        assert.equal(errorCode(await fresh.call('snapshot')), 'session-unavailable');
        releaseClose();
        await closed;
        assert.equal(sourcePage().isClosed(), true);
        assert.equal(ownerPage.isClosed(), false);
        await ownerPage.goto(`${owner}/`);
        assert.equal(errorCode(await old.call('current_task')), 'session-unavailable');
        assert.equal(errorCode(await fresh.call('current_task')), 'session-unavailable');
      },
    );
  },
);

test(
  'замена идентичного узла после защищённого снимка не привязывает старый номер к новому объекту',
  { timeout: 60_000 },
  async () => {
    await stand(
      async ({
        runtime,
        connect,
        login,
        sourcePage,
        collector,
        armReplacement,
        disarmReplacement,
        snapshotObserveCalls,
        successfulReads,
      }: any) => {
        await runtime.open();
        await login();
        const client = await connect();
        const before = await collector().observeTargets(1);
        const target = before.candidates.find(
          (item: any) => item.text === 'Synthetic visible text',
        );
        assert.ok(target);
        armReplacement();
        const response = await client.call('snapshot');
        const snapshot = snapshotFrom(response);
        assert.equal(snapshot.snapshot, 1);
        assert.equal(
          snapshot.elements.find((item: any) => item.text === target.text)?.n,
          target.nodeNumber,
        );
        assert.equal(
          response.result.content.find((part: any) => part.type === 'image')?.mimeType,
          'image/png',
        );
        disarmReplacement();
        if (snapshotObserveCalls() === 0)
          await sourcePage().getByRole('button', { name: 'Replace synthetic node' }).click();
        const after = await collector().observeTargets(1);
        const replacement = after.candidates.find(
          (item: any) => item.nodeNumber === target.nodeNumber,
        );
        assert.equal(replacement.text, target.text);
        assert.equal(replacement.descriptor, target.descriptor);
        assert.notEqual(replacement.identity, target.identity);
        assert.deepEqual(await collector().readObservedTarget(1, target.nodeNumber, target), {
          ok: false,
          code: 'stale',
        });
        assert.equal(successfulReads(), 0);
        const read = await client.call('readText', {
          snapshotNumber: 1,
          nodeNumber: target.nodeNumber,
        });
        assert.deepEqual(
          {
            isError: read.result?.isError,
            code: read.result?.content?.[0]?.text,
            successfulReads: successfulReads(),
            snapshotObserveCalls: snapshotObserveCalls(),
          },
          { isError: true, code: 'stale', successfulReads: 0, snapshotObserveCalls: 0 },
        );
      },
    );
  },
);

test(
  'закрывает окно и отказывает старому и новому соединениям пока исполнитель работает: ошибка закрытия',
  { timeout: 60_000 },
  async () => {
    await stand(async (fixture: any) => {
      await fixture.runtime.open();
      await fixture.login();
      const oldPage = fixture.sourcePage();
      fixture.setCloseFailure(true);
      await assert.rejects(fixture.runtime.closeSource(), /source-close-failed/);
      assert.equal(oldPage.isClosed(), false);
      await assert.rejects(fixture.runtime.open(), /session-unavailable/);
      assert.equal(fixture.sourcePage(), oldPage);
    });
  },
);
