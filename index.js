'use strict';
require('./env'); // load .env first: the modules below read process.env when they load
const http = require('http');
const fs = require('fs');
const path = require('path');
const ai = require('./ai');
const auth = require('./auth');
const gate = require('./gate');
const dataApi = require('./data');
const feed = require('./feed');
const { securityHeaders } = require('./security');

const port = process.env.PORT || 1337;

const publicDir = path.join(__dirname, 'public');
const mimeTypes = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webmanifest': 'application/manifest+json',
    '.json': 'application/json',
};

function redirect(res, location) {
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
    res.end();
}

const server = http.createServer((req, res) => {
    // Every response (pages, files, API answers, errors) carries them.
    for (const [name, value] of Object.entries(securityHeaders())) res.setHeader(name, value);
    let pathname;
    try {
        pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch (e) {
        res.writeHead(400);
        return res.end('400 Bad Request');
    }
    if (pathname.startsWith('/api/auth/')) return auth.handle(req, res, pathname);

    // One rule set (gate.js) decides who may see what; Vercel's middleware uses it too.
    const verdict = gate.decide(pathname, req.headers.cookie);
    if (verdict.action === 'redirect') return redirect(res, verdict.location);
    if (verdict.action === 'deny') {
        if (verdict.json) {
            res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            return res.end(JSON.stringify({ error: 'Sign in required.' }));
        }
        res.writeHead(401, { 'Cache-Control': 'no-store' });
        return res.end('401 Sign in required');
    }

    if (pathname === '/api/data') return dataApi.handle(req, res);
    if (pathname === feed.FEED_PATH) return feed.handleFeed(req, res);
    if (pathname === feed.KEY_PATH) return feed.handleKey(req, res);
    if (pathname.startsWith('/api/ai/')) return ai.handle(req, res, pathname);
    if (pathname === '/') pathname = '/index.html';

    // Resolve inside public/ and refuse anything that escapes it.
    const filePath = path.join(publicDir, pathname);
    if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
        res.writeHead(403);
        return res.end('403 Forbidden');
    }

    const contentType = mimeTypes[path.extname(filePath).toLowerCase()] || 'application/octet-stream';

    fs.readFile(filePath, (error, content) => {
        if (error) {
            res.writeHead(404);
            res.end('404 Not Found');
        } else {
            const headers = { 'Content-Type': contentType };
            // The service worker must always be re-checked, or updates get stuck.
            if (pathname === '/sw.js') headers['Cache-Control'] = 'no-cache';
            res.writeHead(200, headers);
            res.end(content);
        }
    });
});

server.listen(port, () => {
    console.log(`Server running on port ${port}`);
});
