import { ClientRequest, IncomingMessage, ServerResponse } from 'http';

// Node renders the head of an outgoing request on its first write() or end(),
// for a piped body inside a stream event of the client's request. An exception
// there becomes the 'error' event of the outgoing request, so it is handled
// like every other failure of that one forward.
export function containSend(p: ClientRequest): void {
  const contain =
    <A extends unknown[], R>(send: (...args: A) => R, refused: R) =>
    (...args: A): R => {
      try {
        return send(...args);
      } catch (err) {
        p.destroy(err as Error);
        return refused;
      }
    };
  p.write = contain(p.write.bind(p) as (...args: unknown[]) => boolean, false);
  p.end = contain(p.end.bind(p) as (...args: unknown[]) => ClientRequest, p);
}

// An answer may end before the request body arrived completely, for example when
// an upstream refuses an upload. The rest is read and discarded: a client that
// sends its whole body first still gets the answer, and its connection can serve
// the next request. When the answer closes the connection, the client gets its
// end at once; the connection closes when the rest arrived, or after
// REST_LIMIT_MS, because closing it earlier can lose the answer.
const REST_LIMIT_MS = 2000;

export function discardRestAfterAnswer(req: IncomingMessage, res: ServerResponse): void {
  // Before the listener of Node's server, which calls destroySoon() when the
  // answer closes the connection.
  res.prependListener('finish', () => {
    if (req.complete) return;
    const { socket } = req;
    const close = socket.destroySoon.bind(socket);
    socket.destroySoon = () => {
      socket.end();
      const timer = setTimeout(() => socket.destroy(), REST_LIMIT_MS);
      timer.unref();
      socket.once('close', () => clearTimeout(timer));
      req.once('end', close);
    };
  });
  res.on('finish', () => {
    // A connection that stays open gets Node's own method back.
    if (!req.complete) Reflect.deleteProperty(req.socket, 'destroySoon');
    req.unpipe();
    req.resume();
  });
}
