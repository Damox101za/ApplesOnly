'use strict';
// Vercel Function for /api/wallpaper-key: the same handler the Node server
// uses. The middleware checks the session, and so does the handler.
require('../env');
const feed = require('../feed');

module.exports = (req, res) => feed.handleKey(req, res);
