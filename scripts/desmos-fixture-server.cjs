/* Disposable external-service fixtures for the actual Desmos acceptance runner.
 * This is not a Desmos replacement: /callback forwards unchanged bytes to Desmos.
 * Node built-ins only, so the file can run in a stock, unmodified Node image. */
const http = require('node:http');
const {readFileSync} = require('node:fs');
const entity = JSON.parse(readFileSync('/fixtures/entity.json', 'utf8'));
const state = {requests: [], brokerSubscriptions: [], callbacks: [], brokerWrites: [], tokenRequests: 0};
const sender = process.env.FIXTURE_SENDER;
const desmos = 'http://desmos:8080';

function send(res, status, body) {
  res.writeHead(status, {'content-type': 'application/json'});
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

async function forward(url, body, contentType = 'application/json') {
  const reply = await fetch(url, {method: 'POST', headers: {'content-type': contentType}, body,
    signal: AbortSignal.timeout(60000)});
  return {status: reply.status, text: await reply.text()};
}

http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const url = new URL(req.url, 'http://fixture:8080');
    let body;
    try { body = raw ? JSON.parse(raw) : undefined; } catch { body = raw; }
    // Keep an audit of endpoint use, never Authorization or signed JWT contents.
    state.requests.push({method: req.method, path: url.pathname, at: new Date().toISOString()});
    if (url.pathname === '/state') return send(res, 200, state);
    if (url.pathname === '/trust.yaml') {
      res.writeHead(200, {'content-type': 'application/yaml'});
      return res.end(`organizations:\n  - name: disposable-public-key-1\n    dlt_address: "${BigInt(sender).toString()}"\n`);
    }
    if (url.pathname === '/rpc') {
      if (!process.env.FIXTURE_RPC) return send(res, 503, {error: 'No disposable RPC configured'});
      const result = await forward(process.env.FIXTURE_RPC, raw);
      res.writeHead(result.status, {'content-type': 'application/json'});
      return res.end(result.text);
    }
    if (url.pathname === '/callback') {
      const result = await forward(`${desmos}/api/v2/notifications/dlt`, raw);
      state.callbacks.push({event: body, status: result.status, response: result.text});
      res.writeHead(result.status, {'content-type': 'application/json'});
      return res.end(result.text);
    }
    if (url.pathname === '/emit') {
      const subscription = state.brokerSubscriptions[0];
      if (!subscription) return send(res, 409, {error: 'Desmos has not subscribed'});
      const notification = {id: 'urn:ngsi-ld:Notification:desmos-compat', type: 'Notification',
        subscriptionId: subscription.id, notifiedAt: new Date().toISOString(), data: [entity]};
      const result = await forward(subscription.notification.endpoint.uri, JSON.stringify(notification));
      return send(res, result.status, {notification, desmosResponse: result.text});
    }
    if (url.pathname === '/.well-known/openid-configuration') {
      return send(res, 200, {issuer: 'http://fixture:8080', token_endpoint: 'http://fixture:8080/token',
        jwks_uri: 'http://fixture:8080/jwks'});
    }
    if (url.pathname === '/token') {
      state.tokenRequests++;
      return send(res, 200, {access_token: 'disposable-fixture-token', token_type: 'Bearer', expires_in: 300});
    }
    if (url.pathname === '/ngsi-ld/v1/subscriptions') {
      if (req.method === 'GET') return send(res, 200, state.brokerSubscriptions);
      if (req.method === 'POST') {
        state.brokerSubscriptions.push(body);
        return send(res, 201);
      }
    }
    if (['/ngsi-ld/v1/entities', '/ngsi-ld/v1/entities/'].includes(url.pathname) && req.method === 'GET') return send(res, 200, []);
    if (url.pathname === `/ngsi-ld/v1/entities/${entity.id}` && req.method === 'GET') {
      // Make consumer publication use the existing-entity/upsert branch.
      return send(res, 200, entity);
    }
    if ((url.pathname === '/ngsi-ld/v1/entityOperations/upsert' ||
         url.pathname === '/ngsi-ld/v1/entities') && req.method === 'POST') {
      state.brokerWrites.push(body);
      return send(res, 204);
    }
    if (url.pathname === `/api/v2/entities/${entity.id}` && req.method === 'GET') {
      if (req.headers.authorization !== 'Bearer disposable-fixture-token') return send(res, 401, {error: 'Fixture token required'});
      return send(res, 200, [{value: Buffer.from(JSON.stringify(entity)).toString('base64')}]);
    }
    return send(res, 404, {error: `No fixture for ${req.method} ${url.pathname}`});
  } catch (error) {
    console.error(error.stack);
    send(res, 500, {error: error.message});
  }
}).listen(8080, '0.0.0.0', () => console.log('Disposable broker/trust/verifier/RPC proxy fixtures ready'));
