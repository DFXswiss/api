import { OutgoingHttpHeaders } from 'http';

// Headers of one connection only (RFC 9110 7.6.1) and `Trailer`, which announces
// fields this process does not pass on: they are never forwarded, in neither
// direction, and neither is a header the sender's `Connection` names. Node
// frames each message itself and sets the `Connection` of its own connection.
const HOP_BY_HOP_HEADERS = ['connection', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'upgrade'];
// Naming one of these in `Connection` does not drop it: the first two frame the
// body (Transfer-Encoding tells Node to send it chunked again), the third is
// documented to pass unchanged.
const KEPT_CONNECTION_OPTIONS = ['content-length', 'transfer-encoding', 'cf-connecting-ip'];

export function connectionOptions(connection = ''): string[] {
  const names = connection.split(',').map((name) => name.trim().toLowerCase());
  return names.filter((name) => !KEPT_CONNECTION_OPTIONS.includes(name));
}

// `connection`: the `Connection` header of the received message.
export function dropConnectionHeaders(headers: OutgoingHttpHeaders, connection?: string): void {
  for (const name of [...HOP_BY_HOP_HEADERS, ...connectionOptions(connection)]) delete headers[name];
}
