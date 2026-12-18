// proxy.mjs: a loopback TCP relay the harness puts between each application process and PostgreSQL / Redis.
//  - Counts bytes in each direction per link: "database bytes" in every report are the bytes PostgreSQL sent to the API
//    and the Worker (what a hosted database bills as transfer) and the bytes they sent to it, measured on the wire
//    exactly as the owner's 2026-12-15 run measured them with a byte-counting proxy.
//  - Injects one fault at a time: cut(name) closes every open connection of that link and refuses new ones until
//    restore(name) (a Redis cache failure, a queue outage), so a fault never touches the shared service container itself.
// Listens on 127.0.0.1 only and connects only to the target the harness gave it (already checked by guard.mjs).
import net from 'node:net';

export function startProxy(links) {
  const state = {};
  const servers = [];
  for (const { name, listenPort, host, port } of links) {
    const st = (state[name] = {
      up: 0,
      down: 0,
      connections: 0,
      refused: 0,
      cut: false,
      sockets: new Set(),
    });
    const server = net.createServer((client) => {
      if (st.cut) {
        st.refused++;
        client.destroy();
        return;
      }
      st.connections++;
      const upstream = net.connect({ host, port });
      st.sockets.add(client);
      st.sockets.add(upstream);
      client.on('data', (b) => {
        st.up += b.length;
      });
      upstream.on('data', (b) => {
        st.down += b.length;
      });
      client.pipe(upstream);
      upstream.pipe(client);
      const close = () => {
        client.destroy();
        upstream.destroy();
        st.sockets.delete(client);
        st.sockets.delete(upstream);
      };
      client.on('error', close);
      upstream.on('error', close);
      client.on('close', close);
      upstream.on('close', close);
    });
    server.listen(listenPort, '127.0.0.1');
    servers.push(server);
  }
  return {
    ready: () =>
      Promise.all(
        servers.map((s) =>
          s.listening ? null : new Promise((r) => s.once('listening', r)),
        ),
      ),
    stats() {
      const out = {};
      for (const [k, v] of Object.entries(state))
        out[k] = {
          up: v.up,
          down: v.down,
          connections: v.connections,
          refused: v.refused,
          cut: v.cut,
        };
      return out;
    },
    cut(name) {
      const st = state[name];
      if (!st) throw new Error(`no proxy link ${name}`);
      st.cut = true;
      for (const s of st.sockets) s.destroy();
      st.sockets.clear();
    },
    restore(name) {
      state[name].cut = false;
    },
    close: () =>
      Promise.all(
        servers.map(
          (s) =>
            new Promise((r) => {
              s.close(() => r());
              for (const st of Object.values(state))
                for (const x of st.sockets) x.destroy();
            }),
        ),
      ),
  };
}
