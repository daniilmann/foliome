const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { EventEmitter }: typeof import('node:events') = require('node:events');
const net: typeof import('node:net') = require('node:net');
const { test }: typeof import('node:test') = require('node:test');

type Candidate = { name: string; load: () => unknown; installer: boolean };

const candidates: Candidate[] = [
  {
    name: 'installer',
    load: () => require('../../../base/install-platform.js').canary,
    installer: true,
  },
  {
    name: 'adapter',
    load: () => require('../../../core/adapters/system/darwin.ts').canary,
    installer: false,
  },
];

for (const candidate of candidates) {
  for (const scenario of [
    'refused',
    'closed-refused',
    'connected',
    'timeout',
    'error',
    'in-use',
  ] as const) {
    test(`${candidate.name} canary: ${scenario}`, { timeout: 2000 }, async (t) => {
      const events: string[] = [];
      const addresses: unknown[] = [];
      const sockets: FakeSocket[] = [];
      let server: FakeServer | undefined;
      let listening = false;
      let target: unknown;

      class FakeSocket extends EventEmitter {
        destroyed = false;
        setTimeout(_ms: number, callback: () => void) {
          if (scenario === 'timeout') queueMicrotask(callback);
          return this;
        }
        destroy() {
          this.destroyed = true;
          return this;
        }
        end() {
          return this.destroy();
        }
      }

      class FakeServer extends EventEmitter {
        closed = false;
        get listening() {
          return listening;
        }
        listen(options: unknown, callback?: () => void) {
          events.push('listen');
          addresses.push(options);
          if (callback) this.once('listening', callback);
          queueMicrotask(() => {
            if (scenario === 'in-use') {
              this.emit('error', Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }));
            } else {
              listening = true;
              events.push('listening');
              this.emit('listening');
            }
          });
          return this;
        }
        close(callback?: () => void) {
          this.closed = true;
          listening = false;
          events.push('close');
          queueMicrotask(() => {
            this.emit('close');
            if (callback) callback();
          });
          return this;
        }
      }

      t.mock.method(net, 'createServer', ((...args: unknown[]) => {
        server = new FakeServer();
        const handler = args.find((arg) => typeof arg === 'function');
        if (typeof handler === 'function')
          server.on('connection', handler as (socket: FakeSocket) => void);
        return server;
      }) as unknown as typeof net.createServer);
      t.mock.method(net, 'createConnection', ((options: unknown) => {
        events.push(listening ? 'connect-listening' : 'connect-without-listener');
        target = options;
        addresses.push(options);
        const socket = new FakeSocket();
        socket.on('error', () => {});
        sockets.push(socket);
        queueMicrotask(() => {
          if (scenario === 'connected') {
            const accepted = new FakeSocket();
            sockets.push(accepted);
            server?.emit('connection', accepted);
            socket.emit('connect');
          } else if (scenario !== 'timeout') {
            if (scenario === 'closed-refused') server?.close();
            const code = scenario === 'error' ? 'ENETUNREACH' : 'ECONNREFUSED';
            socket.emit('error', Object.assign(new Error(code), { code }));
          }
        });
        return socket;
      }) as typeof net.createConnection);

      const canary = candidate.load();
      assert.equal(typeof canary, 'function', 'B: export the existing canary function');
      let result: unknown;
      let rejected = false;
      let rejection: unknown;
      try {
        result = await (canary as () => Promise<unknown>)();
      } catch (error) {
        rejected = true;
        rejection = error;
      }

      if (scenario === 'refused') {
        assert.deepEqual(target, { host: '127.0.0.1', port: 49151 }, 'probe target');
      }
      assert.ok(server, 'canary must create its own listener');
      assert.deepEqual(addresses[0], { host: '127.0.0.1', port: 49151, exclusive: true });
      assert.ok(server.closed, 'listener must be closed');
      assert.ok(
        sockets.every((socket) => socket.destroyed),
        'every socket must be closed',
      );
      if (scenario === 'in-use') {
        assert.ok(
          !events.some((event) => event.startsWith('connect')),
          'no probe after bind error',
        );
      } else {
        assert.deepEqual(addresses[1], { host: '127.0.0.1', port: 49151 });
        assert.ok(events.indexOf('listening') < events.indexOf('connect-listening'));
        assert.ok(events.includes('connect-listening'), 'probe requires a live listener');
      }
      if (candidate.installer) {
        assert.equal(rejected, scenario !== 'refused');
        if (scenario === 'in-use') assert.equal((rejection as Error).message, 'boundary-pf-busy');
      } else {
        assert.equal(rejected, false);
        assert.equal(result === 'refused', scenario === 'refused');
        if (scenario === 'in-use') assert.equal(result, 'busy');
      }
    });
  }
}
