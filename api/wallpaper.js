'use strict';
// Vercel Function for /api/wallpaper: the same handler the Node server uses.
// It checks the wallpaper key itself; there is no session here.
require('../env');
const feed = require('../feed');

module.exports = (req, res) => feed.handleFeed(req, res);
