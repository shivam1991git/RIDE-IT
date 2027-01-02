// Walks every route the API really has, so a new endpoint without an access
// check fails here even if nobody wrote a test for it.
const h = require('../setup/helpers');

beforeAll(h.setup);
afterAll(h.teardown);

const PUBLIC = new Set([
    'GET ', 'GET /api/health', 'GET /api/meta', 'GET /api/geo/service-area', 'GET /api/geo/popular', 'GET /api/geo/search', 'GET /api/geo/reverse',
    'GET /api/fares/categories', 'GET /api/cars', 'GET /api/cars/:id', 'GET /api/rentals/options', 'POST /api/rentals/search',
    'POST /api/auth/register', 'POST /api/auth/login', 'POST /api/auth/logout', 'GET /api/auth/session', 'POST /api/auth/forgot-password', 'POST /api/auth/reset-password', 'POST /api/auth/verify-email',
    'GET /api/payments/config', 'POST /api/payments/webhook', 'GET /api/chat/status', 'POST /api/chat',
    // Read-only ride catalogue, price quotes, and trip pages opened by a secret link.
    'GET /api/circuits', 'GET /api/promos/offers', 'POST /api/rides/quote', 'GET /api/share/:token',
]);

function listRoutes(stack, prefix = '') {
    return stack.flatMap(layer => {
        if (layer.route) return Object.keys(layer.route.methods).map(method => `${method.toUpperCase()} ${prefix}${layer.route.path}`.replace(/(.)\/$/, '$1'));
        if (layer.name !== 'router') return [];
        const mount = layer.regexp.source.replace('\\/?(?=\\/|$)', '').replace(/^\^/, '').replace(/\\\//g, '/');
        return listRoutes(layer.handle.stack, prefix + mount);
    });
}

const call = (agent, route) => {
    const [method, path] = route.split(' ');
    return agent[method.toLowerCase()](path.replace(/:\w+/g, 'f'.repeat(24)))[method === 'GET' ? 'query' : 'send']({});
};

test('every route refuses callers without the right role', async () => {
    const routes = [...new Set(listRoutes(h.getApp()._router.stack))];
    expect(routes.length).toBeGreaterThan(70);
    const [rider, driver, support] = await Promise.all([h.customer(), h.driver(), h.admin('support')]);
    const open = [];
    for (const route of routes) {
        if (!PUBLIC.has(route)) {
            // The chat ticket form checks its message before asking for a sign-in.
            const res = route === 'POST /api/chat/ticket' ? await h.request().post('/api/chat/ticket').send({ message: 'I need help with a booking' }) : await call(h.request(), route);
            if (res.status !== 401) open.push(`${route} without sign-in: ${res.status}`);
        }
        if (route.includes('/api/admin')) {
            for (const [name, agent] of [['customer', rider], ['driver', driver]]) {
                const res = await call(agent, route);
                if (res.status !== 403) open.push(`${route} as ${name}: ${res.status}`);
            }
            // Support may read and handle tickets; everything else that writes is off limits.
            if (!route.startsWith('GET') && !route.includes('/support')) {
                const res = await call(support, route);
                if (res.status !== 403) open.push(`${route} as support: ${res.status}`);
            }
        }
        if (route.includes('/api/driver')) {
            const res = await call(rider, route);
            if (res.status !== 403) open.push(`${route} as customer: ${res.status}`);
        }
    }
    expect(open).toEqual([]);
});

test('query operators and wrong types are refused, never run', async () => {
    const attacks = [
        { role: 'customer', identifier: { $ne: null }, password: { $ne: null } },
        { role: 'customer', identifier: 'asha', password: { $gt: '' } },
        { role: 'customer', identifier: ['asha'], password: 'x' },
        { role: '__proto__', identifier: 'asha', password: 'x' },
    ];
    for (const body of attacks) await h.request().post('/api/auth/login').send(body).expect(400);
    await h.request().post('/api/auth/reset-password').send({ role: 'customer', token: { $ne: null }, password: 'Passw0rd!' }).expect(400);
    const admin = await h.admin();
    for (const q of ['q[$ne]=1', 'status[$ne]=x', 'q=(((', 'q=.*', 'page=-1', 'page=1e99', 'limit=100000', 'view[$gt]=']) {
        for (const list of ['bookings', 'customers', 'drivers', 'support', 'audit', 'feedback']) {
            const res = await admin.get(`/api/admin/${list}?${q}`);
            expect([list, q, res.status < 500]).toEqual([list, q, true]);
            expect((res.body.items || []).length).toBeLessThanOrEqual(50);
        }
    }
});
